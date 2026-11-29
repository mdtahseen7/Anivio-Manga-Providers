/**
 * Flame Comics Manga Provider Plugin for Anivio
 *
 * Conforms to Anivio Plugin Guide §11 (manga providers):
 * - Single self-contained file, no import/export, native async/await (QuickJS).
 * - getChapters(mangaId, title): mangaId is AniList ID ("119257", "anilist:119257"), MAL ID ("mal:132214"), or "603" (Test).
 * - getChapterImages(chapterId): chapterId is "<series_id>/<chapter_token>".
 *
 * Uses Next.js SSR JSON (__NEXT_DATA__) on flamecomics.xyz:
 *   browse:   GET https://flamecomics.xyz/browse
 *   chapters: GET https://flamecomics.xyz/series/{series_id}
 *   pages:    GET https://flamecomics.xyz/series/{series_id}/{token} -> cdn.flamecomics.xyz
 */

var HOST = 'https://flamecomics.xyz';
var CDN_BASE = 'https://cdn.flamecomics.xyz';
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

function extractNextData(html) {
    var m = String(html || '').match(/<script\s+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!m || !m[1]) return null;
    try {
        return JSON.parse(m[1]);
    } catch (e) {
        return null;
    }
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
        addTitle("Omniscient Reader's Viewpoint");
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

function parseAltTitles(rawAlt) {
    if (!rawAlt) return [];
    if (Array.isArray(rawAlt)) return rawAlt;
    if (typeof rawAlt === 'string') {
        try {
            var parsed = JSON.parse(rawAlt);
            if (Array.isArray(parsed)) return parsed;
        } catch (e) {}
        return rawAlt.split(/[,;|/]+/);
    }
    return [];
}

function pickBestSeries(catalog, queryTitles) {
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < catalog.length; i++) {
        var item = catalog[i];
        if (!item || !item.series_id) continue;

        var candidateNames = [];
        if (item.title) candidateNames.push(item.title);
        var alts = parseAltTitles(item.altTitles);
        for (var a = 0; a < alts.length; a++) {
            if (alts[a]) candidateNames.push(String(alts[a]).trim());
        }

        for (var qIdx = 0; qIdx < queryTitles.length; qIdx++) {
            var qt = queryTitles[qIdx];
            var qClean = cleanTitle(qt);
            for (var cIdx = 0; cIdx < candidateNames.length; cIdx++) {
                var cn = candidateNames[cIdx];
                var s = Math.max(scoreTitle(qt, cn), scoreTitle(qClean, cleanTitle(cn)));
                if (s > bestScore) {
                    bestScore = s;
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
        console.log('[flamecomics] getChapters id=' + mangaId + ' titles=' + JSON.stringify(titles.slice(0, 3)));

        var browseRes = await fetch(HOST + '/browse', {
            headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!browseRes.ok) {
            console.log('[flamecomics] browse HTTP ' + browseRes.status);
            return [];
        }
        var browseHtml = await browseRes.text();
        var nextData = extractNextData(browseHtml);
        var catalog = nextData && nextData.props && nextData.props.pageProps && Array.isArray(nextData.props.pageProps.series)
            ? nextData.props.pageProps.series
            : [];
        if (!catalog.length) return [];

        var chosen = pickBestSeries(catalog, titles);
        if (!chosen) {
            console.log('[flamecomics] no matching series found in browse catalog');
            return [];
        }
        console.log('[flamecomics] matched: ' + chosen.title + ' (series_id=' + chosen.series_id + ')');

        var seriesRes = await fetch(HOST + '/series/' + encodeURIComponent(String(chosen.series_id)), {
            headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Referer': HOST + '/browse' }
        });
        if (!seriesRes.ok) {
            console.log('[flamecomics] series HTTP ' + seriesRes.status);
            return [];
        }
        var seriesHtml = await seriesRes.text();
        var sNext = extractNextData(seriesHtml);
        var chapters = sNext && sNext.props && sNext.props.pageProps && Array.isArray(sNext.props.pageProps.chapters)
            ? sNext.props.pageProps.chapters
            : [];
        if (!chapters.length) return [];

        var out = [];
        var seenIds = {};
        for (var i = 0; i < chapters.length; i++) {
            var ch = chapters[i];
            if (!ch || !ch.token || ch.hidden || ch.draft) continue;
            var cid = String(ch.series_id || chosen.series_id) + '/' + String(ch.token);
            if (seenIds[cid]) continue;
            seenIds[cid] = true;

            var num = parseFloat(ch.chapter);
            var numVal = isNaN(num) ? (out.length + 1) : num;
            var numDisp = String(ch.chapter != null ? ch.chapter : numVal).replace(/\.00$/, '');
            var label = 'Chapter ' + numDisp;
            if (ch.title && String(ch.title).trim()) {
                label += ': ' + String(ch.title).trim();
            }

            out.push({
                id: cid,
                number: numVal,
                title: label.slice(0, 120)
            });
        }

        out.sort(function (a, b) { return a.number - b.number; });
        console.log('[flamecomics] returning ' + out.length + ' chapters');
        return out;
    } catch (e) {
        console.error('[flamecomics] getChapters fatal: ' + (e && e.message));
        return [];
    }
}

async function getChapterImages(chapterId) {
    try {
        var cid = String(chapterId == null ? '' : chapterId).trim().replace(/^\/+/, '');
        if (!cid || cid.indexOf('/') === -1) return [];

        var url = HOST + '/series/' + cid;
        console.log('[flamecomics] getChapterImages ' + url);
        var res = await fetch(url, {
            headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) {
            console.log('[flamecomics] chapter HTTP ' + res.status);
            return [];
        }
        var html = await res.text();
        var nextData = extractNextData(html);
        var ch = nextData && nextData.props && nextData.props.pageProps && nextData.props.pageProps.chapter
            ? nextData.props.pageProps.chapter
            : null;
        if (!ch || !ch.images || typeof ch.images !== 'object') return [];

        var seriesId = ch.series_id || cid.split('/')[0];
        var token = ch.token || cid.split('/')[1];
        var cacheBuster = ch.edit_time || ch.release_date || '';

        var keys = Object.keys(ch.images).sort(function (a, b) {
            return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0);
        });

        var out = [];
        for (var i = 0; i < keys.length; i++) {
            var img = ch.images[keys[i]];
            if (!img || !img.name) continue;
            var imgUrl = CDN_BASE + '/uploads/images/series/' + encodeURIComponent(String(seriesId))
                + '/' + encodeURIComponent(String(token))
                + '/' + encodeURIComponent(String(img.name)).replace(/%2F/g, '/')
                + (cacheBuster ? ('?' + cacheBuster) : '');
            out.push({
                url: imgUrl,
                headers: {
                    'Referer': HOST + '/',
                    'User-Agent': UA
                }
            });
        }
        return out;
    } catch (e) {
        console.error('[flamecomics] getChapterImages fatal: ' + (e && e.message));
        return [];
    }
}

module.exports.getChapters = getChapters;
module.exports.getChapterImages = getChapterImages;
globalThis.getChapters = getChapters;
globalThis.getChapterImages = getChapterImages;
