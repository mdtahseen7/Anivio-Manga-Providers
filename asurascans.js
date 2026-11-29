/**
 * Asura Scans Manga Provider Plugin for Anivio
 *
 * Conforms to Anivio Plugin Guide §11 (manga providers):
 * - Single self-contained file, no import/export, native async/await (QuickJS).
 * - getChapters(mangaId, title): mangaId is AniList ID ("105398", "anilist:105398"), MAL ID ("mal:121496"), or "603" (Test).
 * - getChapterImages(chapterId): chapterId is "<seriesSlug>::<chapterNumber>".
 *
 * Uses official Asura Scans REST API (api.asurascans.com):
 *   search:   GET https://api.asurascans.com/api/series?search={query}
 *   chapters: GET https://api.asurascans.com/api/series/{slug}/chapters
 *   pages:    GET https://api.asurascans.com/api/series/{slug}/chapters/{number}
 */

var SITE_URL = 'https://asurascans.com';
var API_BASE = 'https://api.asurascans.com';
var ANILIST_GQL = 'https://graphql.anilist.co';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function normTitle(s) {
    return String(s == null ? '' : s)
        .replace(/[`’‘']/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanTitle(s) {
    return String(s == null ? '' : s)
        .replace(/[`’‘]/g, "'")
        .replace(/\s*\(\d{4}\)/g, '')
        .replace(/\s*[:\-–—]\s*(?:manhwa|manga|webtoon|novel)$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function scoreTitle(query, candidate) {
    var q = normTitle(query);
    var c = normTitle(candidate);
    if (!q || !c) return 0;
    if (c === q) return 100;
    if (c.indexOf(q) === 0 || q.indexOf(c) === 0) return 85;
    if (c.indexOf(q) !== -1 || q.indexOf(c) !== -1) return 70;
    var qw = q.split(' ');
    var cw = c.split(' ');
    var hit = 0;
    for (var i = 0; i < qw.length; i++) {
        if (qw[i].length > 1 && cw.indexOf(qw[i]) !== -1) hit++;
    }
    if (qw.length > 0 && hit === qw.length) return 65;
    if (qw.length > 0 && hit > 0) return Math.round((hit / qw.length) * 50);
    return 0;
}

async function resolveMangaTitles(mangaId, fallbackTitle) {
    var titles = [];
    function addTitle(t) {
        if (t && typeof t === 'string') {
            var trimmed = t.replace(/[`’‘]/g, "'").trim();
            if (trimmed && titles.indexOf(trimmed) === -1) titles.push(trimmed);
        }
    }

    if (fallbackTitle && String(fallbackTitle).trim()) {
        addTitle(String(fallbackTitle));
    }

    var raw = String(mangaId == null ? '' : mangaId).trim();
    if (raw === '603' && titles.length === 0) {
        addTitle('Solo Leveling');
        return titles;
    }

    var isMal = raw.toLowerCase().indexOf('mal:') === 0;
    var isAnilist = raw.toLowerCase().indexOf('anilist:') === 0;
    var bare = raw.replace(/^(?:anilist|mal):/i, '').split(':')[0].trim();

    if (bare && /^\d+$/.test(bare)) {
        try {
            var gqlQuery = isMal
                ? 'query ($id: Int) { Media (idMal: $id, type: MANGA) { title { english romaji native } synonyms } }'
                : 'query ($id: Int) { Media (id: $id, type: MANGA) { title { english romaji native } synonyms } }';
            var res = await fetch(ANILIST_GQL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': UA },
                body: JSON.stringify({ query: gqlQuery, variables: { id: parseInt(bare, 10) } })
            });
            if (res.ok) {
                var data = await res.json();
                var m = data && data.data && data.data.Media;
                if (m && m.title) {
                    addTitle(m.title.english);
                    addTitle(m.title.romaji);
                    if (Array.isArray(m.synonyms)) {
                        for (var s = 0; s < Math.min(m.synonyms.length, 4); s++) {
                            addTitle(m.synonyms[s]);
                        }
                    }
                    addTitle(m.title.native);
                }
            }
        } catch (e) {}
    } else if (raw && titles.length === 0 && !isAnilist && !isMal) {
        addTitle(raw);
    }

    return titles;
}

async function searchAsura(query) {
    if (!query) return [];
    try {
        var url = API_BASE + '/api/series?search=' + encodeURIComponent(query);
        var res = await fetch(url, {
            headers: {
                'User-Agent': UA,
                'Accept': 'application/json',
                'Origin': SITE_URL,
                'Referer': SITE_URL + '/'
            }
        });
        if (!res.ok) return [];
        var json = await res.json();
        return (json && Array.isArray(json.data)) ? json.data : [];
    } catch (e) {
        return [];
    }
}

function pickBestSeries(candidates, queryTitles) {
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < candidates.length; i++) {
        var item = candidates[i];
        if (!item || !item.slug) continue;

        var candidateNames = [];
        if (item.title) candidateNames.push(item.title);
        if (Array.isArray(item.alt_titles)) {
            for (var a = 0; a < item.alt_titles.length; a++) {
                if (item.alt_titles[a]) candidateNames.push(item.alt_titles[a]);
            }
        }

        for (var qIdx = 0; qIdx < queryTitles.length; qIdx++) {
            var qt = queryTitles[qIdx];
            var qClean = cleanTitle(qt);
            for (var cIdx = 0; cIdx < candidateNames.length; cIdx++) {
                var cn = candidateNames[cIdx];
                var s = Math.max(scoreTitle(qt, cn), scoreTitle(qClean, cleanTitle(cn)));
                // Slight preference for matching earlier/primary titles
                var weighted = s - (qIdx === 0 ? 0 : 1);
                if (weighted > bestScore) {
                    bestScore = weighted;
                    best = item;
                }
            }
        }
    }
    return bestScore >= 50 ? best : null;
}

async function getChapters(mangaId, title) {
    try {
        var titles = await resolveMangaTitles(mangaId, title);
        if (!titles.length) return [];
        console.log('[asurascans] getChapters id=' + mangaId + ' titles=' + JSON.stringify(titles.slice(0, 3)));

        var candidates = [];
        var seenSlugs = {};
        for (var t = 0; t < titles.length; t++) {
            var q = cleanTitle(titles[t]) || titles[t];
            var found = await searchAsura(q);
            for (var f = 0; f < found.length; f++) {
                if (found[f] && found[f].slug && !seenSlugs[found[f].slug]) {
                    seenSlugs[found[f].slug] = true;
                    candidates.push(found[f]);
                }
            }
            var early = pickBestSeries(candidates, titles);
            if (early && scoreTitle(titles[0], early.title) >= 85) break;
        }

        var chosen = pickBestSeries(candidates, titles);
        if (!chosen) {
            console.log('[asurascans] no matching series found');
            return [];
        }
        console.log('[asurascans] matched: ' + chosen.title + ' (slug=' + chosen.slug + ')');

        var chUrl = API_BASE + '/api/series/' + encodeURIComponent(chosen.slug) + '/chapters';
        var chRes = await fetch(chUrl, {
            headers: {
                'User-Agent': UA,
                'Accept': 'application/json',
                'Origin': SITE_URL,
                'Referer': SITE_URL + '/'
            }
        });
        if (!chRes.ok) {
            console.log('[asurascans] chapters HTTP ' + chRes.status);
            return [];
        }
        var chJson = await chRes.json();
        var rows = (chJson && Array.isArray(chJson.data)) ? chJson.data : [];
        if (!rows.length) return [];

        var out = [];
        var seenNums = {};
        for (var i = 0; i < rows.length; i++) {
            var ch = rows[i];
            if (!ch || ch.number === undefined || ch.number === null) continue;
            var numVal = parseFloat(ch.number);
            if (isNaN(numVal)) continue;

            var chapKey = String(ch.number);
            if (seenNums[chapKey]) continue;
            seenNums[chapKey] = true;

            var label = 'Chapter ' + chapKey;
            if (ch.title && String(ch.title).trim()) {
                label += ': ' + String(ch.title).trim();
            }

            out.push({
                id: chosen.slug + '::' + chapKey,
                number: numVal,
                title: label.slice(0, 120)
            });
        }

        out.sort(function (a, b) { return a.number - b.number; });
        console.log('[asurascans] returning ' + out.length + ' chapters');
        return out;
    } catch (e) {
        console.error('[asurascans] getChapters fatal: ' + (e && e.message));
        return [];
    }
}

async function getChapterImages(chapterId) {
    try {
        var raw = String(chapterId == null ? '' : chapterId).trim();
        var sep = raw.indexOf('::');
        if (sep === -1) return [];
        var slug = raw.slice(0, sep);
        var chapNum = raw.slice(sep + 2);
        if (!slug || !chapNum) return [];

        console.log('[asurascans] getChapterImages ' + slug + ' ch=' + chapNum);
        var url = API_BASE + '/api/series/' + encodeURIComponent(slug) + '/chapters/' + encodeURIComponent(chapNum);
        var res = await fetch(url, {
            headers: {
                'User-Agent': UA,
                'Accept': 'application/json',
                'Origin': SITE_URL,
                'Referer': SITE_URL + '/'
            }
        });
        if (!res.ok) {
            console.log('[asurascans] pages HTTP ' + res.status);
            return [];
        }
        var json = await res.json();
        var pages = json && json.data && json.data.chapter && Array.isArray(json.data.chapter.pages)
            ? json.data.chapter.pages
            : [];

        var out = [];
        for (var i = 0; i < pages.length; i++) {
            var p = pages[i];
            var imgUrl = p && (typeof p === 'string' ? p : p.url);
            if (!imgUrl) continue;
            out.push({
                url: String(imgUrl).trim(),
                headers: {
                    'Referer': SITE_URL + '/',
                    'User-Agent': UA
                }
            });
        }
        return out;
    } catch (e) {
        console.error('[asurascans] getChapterImages fatal: ' + (e && e.message));
        return [];
    }
}

module.exports.getChapters = getChapters;
module.exports.getChapterImages = getChapterImages;
globalThis.getChapters = getChapters;
globalThis.getChapterImages = getChapterImages;
