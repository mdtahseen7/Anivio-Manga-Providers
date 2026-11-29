/**
 * MangaKatana Manga Provider Plugin for Anivio
 *
 * Conforms to Anivio Plugin Guide §11 (manga providers):
 * - Single self-contained file, no import/export, native async/await (QuickJS).
 * - getChapters(mangaId, title): mangaId is AniList ID, MAL ID, or "603" (Test).
 * - getChapterImages(chapterId): full chapter URL on mangakatana.com.
 */

var HOST = 'https://mangakatana.com';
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

function decodeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&amp;/g, '&')
        .replace(/&#0*39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function absUrl(u) {
    if (!u) return '';
    if (u.indexOf('http') === 0) return u;
    if (u.indexOf('//') === 0) return 'https:' + u;
    if (u.charAt(0) === '/') return HOST + u;
    return HOST + '/' + u;
}

async function resolveMangaTitles(mangaId, fallbackTitle) {
    var titles = [];
    function addTitle(t) {
        if (t && typeof t === 'string') {
            var trimmed = t.replace(/[`’‘]/g, "'").trim();
            if (trimmed && titles.indexOf(trimmed) === -1) titles.push(trimmed);
        }
    }

    if (fallbackTitle && String(fallbackTitle).trim()) addTitle(String(fallbackTitle));

    var raw = String(mangaId == null ? '' : mangaId).trim();
    if (raw === '603' && titles.length === 0) {
        addTitle('Solo Leveling');
        return titles;
    }

    var isMal = raw.toLowerCase().indexOf('mal:') === 0;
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
                        for (var s = 0; s < Math.min(m.synonyms.length, 4); s++) addTitle(m.synonyms[s]);
                    }
                    addTitle(m.title.native);
                }
            }
        } catch (e) {}
    } else if (raw && titles.length === 0) {
        addTitle(raw);
    }

    return titles;
}

async function searchMangaKatana(query) {
    if (!query) return [];
    try {
        var url = HOST + '/?search=' + encodeURIComponent(query) + '&search_by=book_name';
        var res = await fetch(url, {
            headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) return { items: [], emptyBody: false };
        var html = await res.text();
        if (!html || !html.length) return { items: [], emptyBody: true };
        var results = [];
        var seen = {};

        // If MangaKatana redirected directly to /manga/<slug> for a single match
        if (res.url && /\/manga\/[^\/]+$/i.test(res.url)) {
            var h1M = html.match(/<h1[^>]*class="[^"]*heading[^"]*"[^>]*>([\s\S]*?)<\/h1>/i);
            var h1Title = h1M ? decodeHtml(h1M[1]) : query;
            return { items: [{ url: res.url.replace(/\/+$/, ''), title: h1Title }], emptyBody: false };
        }

        // Standard #book_list cards: <h3 class="title"><a href="https://mangakatana.com/manga/...">Title</a></h3>
        var cardRe = /<h3[^>]*class="[^"]*title[^"]*"[^>]*>\s*<a[^>]*href="(https?:\/\/[^"]+\/manga\/[^"\/]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        var m;
        while ((m = cardRe.exec(html)) !== null) {
            var link = absUrl(m[1]).replace(/\/+$/, '');
            var title = decodeHtml(m[2]);
            if (link && title && !seen[link]) {
                seen[link] = true;
                results.push({ url: link, title: title });
            }
        }

        // Fallback link scan if class changed
        if (!results.length) {
            var linkRe = /<a[^>]*href="(https?:\/\/mangakatana\.com\/manga\/[^"\/]+)"[^>]*>([\s\S]*?)<\/a>/gi;
            while ((m = linkRe.exec(html)) !== null) {
                var u = m[1].replace(/\/+$/, '');
                var t = decodeHtml(m[2]);
                if (u && t && t.length > 1 && t.length < 140 && !seen[u]) {
                    seen[u] = true;
                    results.push({ url: u, title: t });
                }
            }
        }
        return { items: results, emptyBody: false };
    } catch (e) {
        return { items: [], emptyBody: false };
    }
}

function pickBestSeries(candidates, queryTitles) {
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i];
        for (var t = 0; t < queryTitles.length; t++) {
            var s = Math.max(
                scoreTitle(queryTitles[t], c.title),
                scoreTitle(cleanTitle(queryTitles[t]), cleanTitle(c.title))
            );
            if (s > bestScore) {
                bestScore = s;
                best = c;
            }
        }
    }
    return bestScore >= 50 ? best : null;
}

async function getChapters(mangaId, title) {
    try {
        var titles = await resolveMangaTitles(mangaId, title);
        if (!titles.length) return [];
        console.log('[mangakatana] getChapters id=' + mangaId + ' titles=' + JSON.stringify(titles.slice(0, 3)));

        var candidates = [];
        var seen = {};
        for (var t = 0; t < titles.length; t++) {
            var q = cleanTitle(titles[t]) || titles[t];
            var searchOut = await searchMangaKatana(q);
            var found = searchOut.items || [];
            for (var f = 0; f < found.length; f++) {
                if (!seen[found[f].url]) {
                    seen[found[f].url] = true;
                    candidates.push(found[f]);
                }
            }
            if (searchOut.emptyBody) break;
            var early = pickBestSeries(candidates, titles);
            if (early && scoreTitle(titles[0], early.title) >= 85) break;
        }

        var chosen = pickBestSeries(candidates, titles);
        if (!chosen) {
            console.log('[mangakatana] no matching series found');
            return [];
        }
        console.log('[mangakatana] matched: ' + chosen.title + ' -> ' + chosen.url);

        var res = await fetch(chosen.url, {
            headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) return [];
        var html = await res.text();

        // Restrict chapters strictly to links belonging to this series URL
        var seriesSlugPath = chosen.url.replace(/^https?:\/\/[^\/]+/, '');
        var escapedPrefix = seriesSlugPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        var chRe = new RegExp('<a[^>]*href="(?:https?:\\/\\/mangakatana\\.com)?(' + escapedPrefix + '\\/c([0-9]+(?:\\.[0-9]+)?)[^"]*)"[^>]*>([\\s\\S]*?)<\\/a>', 'gi');

        var out = [];
        var seenCh = {};
        var m;
        while ((m = chRe.exec(html)) !== null) {
            var chUrl = absUrl(m[1]);
            if (seenCh[chUrl]) continue;
            seenCh[chUrl] = true;

            var num = parseFloat(m[2]);
            if (isNaN(num)) continue;
            var txt = decodeHtml(m[3]);
            var label = txt || ('Chapter ' + m[2]);

            out.push({
                id: chUrl,
                number: num,
                title: label.slice(0, 120)
            });
        }

        out.sort(function (a, b) { return a.number - b.number; });
        console.log('[mangakatana] returning ' + out.length + ' chapters');
        return out;
    } catch (e) {
        console.error('[mangakatana] getChapters fatal: ' + (e && e.message));
        return [];
    }
}

async function getChapterImages(chapterId) {
    try {
        var url = String(chapterId == null ? '' : chapterId).trim();
        if (!url) return [];
        if (url.indexOf('http') !== 0) url = absUrl(url);
        console.log('[mangakatana] getChapterImages ' + url);

        var res = await fetch(url, {
            headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) return [];
        var html = await res.text();

        var arrM = html.match(/var\s+thzq\s*=\s*\[([\s\S]*?)\]\s*;?/i)
            || html.match(/var\s+(?:ytaw|htao)\s*=\s*\[([\s\S]*?)\]\s*;?/i);
        var out = [];
        var seen = {};
        if (arrM && arrM[1]) {
            var urlRe = /['"](https?:\/\/[^'"]+)['"]/gi;
            var um;
            while ((um = urlRe.exec(arrM[1])) !== null) {
                var img = um[1].trim();
                if (!img || seen[img]) continue;
                seen[img] = true;
                out.push({
                    url: img,
                    headers: { 'Referer': HOST + '/', 'User-Agent': UA }
                });
            }
        }
        return out;
    } catch (e) {
        console.error('[mangakatana] getChapterImages fatal: ' + (e && e.message));
        return [];
    }
}

module.exports.getChapters = getChapters;
module.exports.getChapterImages = getChapterImages;
globalThis.getChapters = getChapters;
globalThis.getChapterImages = getChapterImages;
