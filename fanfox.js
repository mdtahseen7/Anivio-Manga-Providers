/**
 * FanFox (MangaFox) Manga Provider Plugin for Anivio
 *
 * Conforms to Anivio Plugin Guide §11 (manga providers):
 * - Single self-contained file, no import/export, native async/await (QuickJS).
 * - Pure ES5 Dean Edwards packer decoder (zero eval) to extract page image URLs.
 * - getChapters(mangaId, title): mangaId is AniList ID, MAL ID, or "603" (Test).
 * - getChapterImages(chapterId): full chapter URL on fanfox.net.
 */

var HOST = 'https://fanfox.net';
var ANILIST_GQL = 'https://graphql.anilist.co';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
var FF_COOKIE = 'isAdult=1';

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

function unpackPacker(src) {
    var m = String(src || '').match(/eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/);
    if (!m) return '';
    var p = m[1];
    var a = parseInt(m[2], 10);
    var c = parseInt(m[3], 10);
    var k = m[4].split('|');

    function encodeToken(num) {
        var prefix = num < a ? '' : encodeToken(Math.floor(num / a));
        var rem = num % a;
        var suffix = rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36);
        return prefix + suffix;
    }

    var dict = {};
    for (var i = 0; i < c; i++) {
        var tok = encodeToken(i);
        dict[tok] = k[i] || tok;
    }

    return p.replace(/\b\w+\b/g, function (w) {
        return Object.prototype.hasOwnProperty.call(dict, w) ? dict[w] : w;
    });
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

async function searchFanFox(query) {
    if (!query) return [];
    try {
        var res = await fetch(HOST + '/search?title=' + encodeURIComponent(query), {
            headers: { 'User-Agent': UA, 'Cookie': FF_COOKIE, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) return [];
        var html = await res.text();
        var results = [];
        var seen = {};
        var re = /<p[^>]*class="[^"]*manga-list-4-item-title[^"]*"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*title="([^"]+)"/gi;
        var m;
        while ((m = re.exec(html)) !== null) {
            var url = absUrl(m[1]).replace(/\/+$/, '') + '/';
            var title = decodeHtml(m[2]);
            if (url && title && !seen[url]) {
                seen[url] = true;
                results.push({ url: url, title: title });
            }
        }
        return results;
    } catch (e) {
        return [];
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
        console.log('[fanfox] getChapters id=' + mangaId + ' titles=' + JSON.stringify(titles.slice(0, 3)));

        var candidates = [];
        var seen = {};
        for (var t = 0; t < titles.length; t++) {
            var q = cleanTitle(titles[t]) || titles[t];
            var found = await searchFanFox(q);
            for (var f = 0; f < found.length; f++) {
                if (!seen[found[f].url]) {
                    seen[found[f].url] = true;
                    candidates.push(found[f]);
                }
            }
            var early = pickBestSeries(candidates, titles);
            if (early && scoreTitle(titles[0], early.title) >= 85) break;
        }

        var chosen = pickBestSeries(candidates, titles);
        if (!chosen) {
            console.log('[fanfox] no matching series found');
            return [];
        }
        console.log('[fanfox] matched: ' + chosen.title + ' -> ' + chosen.url);

        var res = await fetch(chosen.url, {
            headers: { 'User-Agent': UA, 'Cookie': FF_COOKIE, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) return [];
        var html = await res.text();

        var slugM = chosen.url.match(/\/manga\/([^\/]+)/i);
        var slug = slugM ? slugM[1] : '';
        var chRe = /<a[^>]*href="(\/manga\/[^"]+\/c([0-9]+(?:\.[0-9]+)?)\/1\.html)"[^>]*>([\s\S]*?)<\/a>/gi;

        var out = [];
        var seenCh = {};
        var m;
        while ((m = chRe.exec(html)) !== null) {
            var rel = m[1];
            if (slug && rel.indexOf('/manga/' + slug + '/') === -1) continue;
            var chUrl = absUrl(rel);
            if (seenCh[chUrl]) continue;
            seenCh[chUrl] = true;

            var num = parseFloat(m[2]);
            if (isNaN(num)) continue;

            var innerTitleM = m[3].match(/<p[^>]*class="[^"]*title3[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
            var label = innerTitleM ? decodeHtml(innerTitleM[1]) : ('Chapter ' + m[2]);

            out.push({
                id: chUrl,
                number: num,
                title: label.slice(0, 120)
            });
        }

        out.sort(function (a, b) { return a.number - b.number; });
        console.log('[fanfox] returning ' + out.length + ' chapters');
        return out;
    } catch (e) {
        console.error('[fanfox] getChapters fatal: ' + (e && e.message));
        return [];
    }
}

async function getChapterImages(chapterId) {
    try {
        var url = String(chapterId == null ? '' : chapterId).trim();
        if (!url) return [];
        if (url.indexOf('http') !== 0) url = absUrl(url);
        console.log('[fanfox] getChapterImages ' + url);

        var res = await fetch(url, {
            headers: { 'User-Agent': UA, 'Cookie': FF_COOKIE, 'Accept': 'text/html,*/*', 'Referer': HOST + '/' }
        });
        if (!res.ok) return [];
        var html = await res.text();

        var out = [];
        var seen = {};
        function pushImg(rawImg) {
            var clean = String(rawImg || '').replace(/\\'/g, "'").replace(/\\\//g, '/').trim();
            if (!clean) return;
            var full = clean.indexOf('//') === 0 ? ('https:' + clean) : absUrl(clean);
            if (!seen[full]) {
                seen[full] = true;
                out.push({
                    url: full,
                    headers: { 'Referer': HOST + '/', 'User-Agent': UA }
                });
            }
        }

        // Primary: unpacked inline newImgs array contains all chapter pages at once
        var unpacked = unpackPacker(html);
        var arrM = unpacked.match(/newImgs\s*=\s*\[([\s\S]*?)\]/i);
        if (arrM && arrM[1]) {
            var uRe = /['"]([^'"]+)['"]/g;
            var um;
            while ((um = uRe.exec(arrM[1])) !== null) pushImg(um[1]);
        }

        // Fallback: chapterfun.ashx if inline packer wasn't present
        if (out.length === 0) {
            var cidM = html.match(/var\s+chapterid\s*=\s*(\d+)/i);
            var cntM = html.match(/var\s+imagecount\s*=\s*(\d+)/i);
            var keyM = html.match(/<input[^>]*id=["']dm5_key["'][^>]*value=["']([^"']*)["']/i);
            var cid = cidM ? cidM[1] : '';
            var total = cntM ? parseInt(cntM[1], 10) : 0;
            var key = keyM ? keyM[1] : '';
            var baseDir = url.replace(/\/[^\/]+$/, '/');
            for (var p = 1; p <= Math.min(total, 150) && out.length < total; p++) {
                var cfRes = await fetch(baseDir + 'chapterfun.ashx?cid=' + cid + '&page=' + p + '&key=' + encodeURIComponent(key), {
                    headers: { 'User-Agent': UA, 'Cookie': FF_COOKIE, 'Referer': url }
                });
                if (!cfRes.ok) break;
                var cfUnpacked = unpackPacker(await cfRes.text());
                var pixM = cfUnpacked.match(/pix\s*=\s*["']([^"']+)["']/);
                var pvM = cfUnpacked.match(/pvalue\s*=\s*\[([^\]]+)\]/);
                if (!pvM) break;
                var pix = pixM ? pixM[1] : '';
                var pvRe = /["']([^"']+)["']/g;
                var pm;
                var added = 0;
                while ((pm = pvRe.exec(pvM[1])) !== null) {
                    pushImg((pm[1].indexOf('//') === 0 || pm[1].indexOf('http') === 0) ? pm[1] : (pix + pm[1]));
                    added++;
                }
                if (added > 1) p += (added - 1);
            }
        }

        return out;
    } catch (e) {
        console.error('[fanfox] getChapterImages fatal: ' + (e && e.message));
        return [];
    }
}

module.exports.getChapters = getChapters;
module.exports.getChapterImages = getChapterImages;
globalThis.getChapters = getChapters;
globalThis.getChapterImages = getChapterImages;
