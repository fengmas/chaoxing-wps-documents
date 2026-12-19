// ==UserScript==
// @name         学习通 WPS 在线文档助手
// @namespace    https://github.com/fengmas/chaoxing-wps-documents
// @version      1.0.0
// @description  在学习通学生学习页扫描、打开并下载真正的 WPS 在线文档，不把图片预览当成文档。
// @author       fengmas
// @homepageURL  https://github.com/fengmas/chaoxing-wps-documents
// @supportURL   https://github.com/fengmas/chaoxing-wps-documents/issues
// @downloadURL  https://raw.githubusercontent.com/fengmas/chaoxing-wps-documents/main/chaoxing-wps-documents.user.js
// @updateURL    https://raw.githubusercontent.com/fengmas/chaoxing-wps-documents/main/chaoxing-wps-documents.user.js
// @match        *://*.chaoxing.com/*
// @match        *://*.superstar.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      chaoxing.com
// @connect      cldisk.com
// @connect      *
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    if (window.top !== window.self) return;
    if (!/\/mycourse\/studentstudy(?:courselist)?/i.test(window.location.pathname)) return;

    const VERSION = '1.0.0';
    const LOG_PREFIX = '[学习通 WPS 文档 v' + VERSION + ']';
    const OBJECT_ID_RE = /^[a-f0-9]{32}$/i;
    const DOCUMENT_EXTENSION_RE = /\.(?:pdf|docx?|pptx?|xlsx?|wps|et|dps|rtf|ofd|txt|md)(?:$|[?#])/i;
    const TREE_LINK_RE = /getTeacherAjax\(\s*["'](\d+)["']\s*,\s*["'](\d+)["']\s*,\s*["'](\d+)["']/gi;
    const MAX_TREE_NODES = 300;
    const TREE_CONCURRENCY = 3;
    const REQUEST_TIMEOUT_MS = 20_000;
    const FAILED_OBJECT_COOLDOWN_MS = 30_000;

    const state = {
        objectCandidates: new Map(),
        pendingObjects: new Map(),
        failedObjects: new Map(),
        unsupportedObjects: new Set(),
        documents: new Map(),
        seenUrls: new Set(),
        observedDocuments: new WeakSet(),
        chapterTitles: new Map(),
        chapterOrder: [],
        cardsTemplate: null,
        currentChapterId: '',
        scanningTree: false,
        scanToken: 0,
        scanTimer: 0,
        renderTimer: 0,
        lastError: '',
        stats: {
            chapterTotal: 0,
            chapterDone: 0,
            chapterFailed: 0,
            objectFailed: 0,
            resolving: 0,
        },
    };

    let ui = null;

    function warn(message, error, context) {
        if (error || context) {
            console.warn(LOG_PREFIX, message, context || '', error || '');
            return;
        }
        console.warn(LOG_PREFIX, message);
    }

    function sleep(ms) {
        return new Promise((resolve) => window.setTimeout(resolve, ms));
    }

    function fetchWithTimeout(url, options = {}) {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        return fetch(url, {
            credentials: 'include',
            cache: 'no-store',
            ...options,
            signal: controller.signal,
        }).finally(() => window.clearTimeout(timer));
    }

    async function fetchJson(url) {
        const response = await fetchWithTimeout(url, {
            headers: { Accept: 'application/json, text/javascript, */*; q=0.01' },
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${url}`);
        }
        const text = await response.text();
        try {
            return JSON.parse(text);
        } catch (error) {
            throw new Error(`接口返回的不是 JSON: ${error.message}`);
        }
    }

    async function fetchHtml(url) {
        const response = await fetchWithTimeout(url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${url}`);
        }
        if (/passport2\.chaoxing\.com\/login/i.test(response.url)) {
            throw new Error('登录状态已失效');
        }
        const text = await response.text();
        if (
            /passport2\.chaoxing\.com\/login/i.test(text) &&
            !/var\s+isChapterCards\s*=\s*true/i.test(text)
        ) {
            throw new Error('接口返回了登录页面');
        }
        return text;
    }

    function decodeHtmlEntities(value) {
        const textarea = document.createElement('textarea');
        textarea.innerHTML = value;
        return textarea.value;
    }

    function isWpsHost(hostname) {
        return /(?:^|\.)(?:wps\.cn|kdocs\.cn|wps\.com|cldisk\.com)$/i.test(hostname);
    }

    function isWpsDocumentUrl(value) {
        if (!value) return false;
        let url;
        try {
            url = value instanceof URL ? value : new URL(value, window.location.href);
        } catch (error) {
            return false;
        }
        if (!/^https?:$/i.test(url.protocol) || !isWpsHost(url.hostname)) return false;
        if (/\.(?:png|jpe?g|gif|webp|svg|css|js|woff2?|ttf)(?:$|\?)/i.test(url.pathname)) {
            return false;
        }
        if (/(?:^|\.)cldisk\.com$/i.test(url.hostname)) {
            return /^wps\d*\.cldisk\.com$/i.test(url.hostname) &&
                (/\/(?:weboffice|api\/wpsdt\/preview)(?:\/|$)/i.test(url.pathname));
        }
        if (/\/shapes\//i.test(url.pathname)) return false;
        return true;
    }

    function unwrapAndNormalizeUrl(rawValue, baseUrl) {
        if (!rawValue || typeof rawValue !== 'string') return null;
        const cleaned = decodeHtmlEntities(rawValue.trim());
        if (!cleaned || /^(?:javascript:|data:|blob:|mailto:|tel:|#)/i.test(cleaned)) {
            return null;
        }

        let url;
        try {
            url = new URL(cleaned, baseUrl || window.location.href);
        } catch (error) {
            return null;
        }

        if (/(?:^|\.)chaoxing\.com$/i.test(url.hostname)) {
            for (const key of ['url', 'target', 'to', 'redirect', 'link']) {
                const nested = url.searchParams.get(key);
                if (nested && /^https?:\/\//i.test(nested)) {
                    return unwrapAndNormalizeUrl(nested, url.href);
                }
            }
        }

        if (!isWpsDocumentUrl(url)) return null;
        if (url.protocol === 'http:' && /(?:^|\.)(?:wps\.cn|kdocs\.cn|wps\.com|cldisk\.com)$/i.test(url.hostname)) {
            url.protocol = 'https:';
        }
        url.hash = '';
        return url.href;
    }

    function extractObjectId(rawValue) {
        if (typeof rawValue !== 'string') return '';
        const match = rawValue.trim().match(OBJECT_ID_RE);
        return match ? match[0].toLowerCase() : '';
    }

    function objectIdFromWpsUrl(rawUrl) {
        let url;
        try {
            url = new URL(rawUrl);
        } catch (error) {
            return '';
        }
        const pathMatch = url.pathname.match(/\/weboffice\/office\/f\/([a-f0-9]{32})(?:\/|$)/i);
        if (pathMatch) return pathMatch[1].toLowerCase();
        for (const key of ['objectId', 'objectid', '_w_third_file_id']) {
            const value = url.searchParams.get(key);
            if (value && OBJECT_ID_RE.test(value)) return value.toLowerCase();
        }
        return '';
    }

    function parseJsonAttribute(rawValue, context) {
        if (!rawValue) return null;
        const text = decodeHtmlEntities(rawValue);
        try {
            return JSON.parse(text);
        } catch (error) {
            warn('无法解析文档属性 JSON', error, context);
            return null;
        }
    }

    function numberOrZero(value) {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : 0;
    }

    function cleanText(value) {
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    }

    function mergeMetadata(previous, incoming) {
        const result = { ...(previous || {}) };
        for (const [key, value] of Object.entries(incoming || {})) {
            if (value === undefined || value === null || value === '') continue;
            if ((key === 'name' || key === 'chapterTitle') && result[key]) continue;
            result[key] = value;
        }
        return result;
    }

    function metadataFromProperty(property, parent) {
        const p = property || {};
        const a = parent || {};
        return {
            name: cleanText(p.name || a.name || p.filename || a.filename),
            type: cleanText(p.type || a.type || p.suffix || a.suffix),
            size: numberOrZero(p.size || a.size || p.length || a.length),
            pagenum: numberOrZero(p.pagenum || a.pagenum || p.pageNum || a.pageNum),
            jobid: cleanText(p.jobid || a.jobid || p._jobid || a._jobid),
            mid: cleanText(p.mid || a.mid),
            download: cleanText(p.download || a.download),
            module: cleanText(p.module || a.module),
            fromV2: cleanText(a._fromV2_ || p._fromV2_),
        };
    }

    function upsertDocument(doc) {
        if (!doc || !doc.key || !isWpsDocumentUrl(doc.wpsUrl)) return;
        const previous = state.documents.get(doc.key);
        state.documents.set(doc.key, {
            ...previous,
            ...doc,
            title: doc.title || previous?.title || '未命名 WPS 文档',
            chapterTitle: doc.chapterTitle || previous?.chapterTitle || '',
            fallbackUrl: doc.fallbackUrl || previous?.fallbackUrl || '',
        });
        state.seenUrls.add(doc.wpsUrl);
        scheduleRender();
    }

    function addDirectWpsUrl(rawUrl, hints = {}) {
        const normalized = unwrapAndNormalizeUrl(rawUrl, hints.baseUrl);
        if (!normalized) return;
        const objectId = objectIdFromWpsUrl(normalized);
        if (objectId) {
            addObjectCandidate(objectId, {
                ...hints,
                directWpsUrl: normalized,
            });
            return;
        }
        const key = 'url:' + normalized;
        upsertDocument({
            key,
            objectId: '',
            title: hints.name || hints.chapterTitle || 'WPS 在线文档',
            chapterTitle: hints.chapterTitle || '',
            wpsUrl: normalized,
            fallbackUrl: '',
            size: numberOrZero(hints.size),
            pagenum: numberOrZero(hints.pagenum),
            extension: hints.type || '',
            source: 'direct-link',
        });
    }

    function addObjectCandidate(rawId, hints = {}) {
        const objectId = extractObjectId(rawId);
        if (!objectId) return;
        const current = state.objectCandidates.get(objectId) || {};
        state.objectCandidates.set(objectId, mergeMetadata(current, hints));

        const directUrl = state.objectCandidates.get(objectId).directWpsUrl;
        if (directUrl && isWpsDocumentUrl(directUrl)) {
            const readyHints = state.objectCandidates.get(objectId);
            upsertDocument({
                key: 'wps:' + objectId,
                objectId,
                title: readyHints.name || readyHints.chapterTitle || 'WPS 在线文档',
                chapterTitle: readyHints.chapterTitle || '',
                wpsUrl: directUrl,
                fallbackUrl: '',
                size: numberOrZero(readyHints.size),
                pagenum: numberOrZero(readyHints.pagenum),
                extension: readyHints.type || '',
                source: 'wps-view',
            });
            return;
        }
        if (state.documents.has('wps:' + objectId)) return;
        if (state.unsupportedObjects.has(objectId)) return;
        scheduleObjectResolution(objectId);
    }

    function scheduleObjectResolution(objectId) {
        if (state.pendingObjects.has(objectId)) return;
        if (state.documents.has('wps:' + objectId)) return;
        if (state.unsupportedObjects.has(objectId)) return;
        const failedAt = state.failedObjects.get(objectId) || 0;
        if (Date.now() - failedAt < FAILED_OBJECT_COOLDOWN_MS) return;

        state.stats.resolving += 1;
        updateStatusOnly();

        const promise = resolveObjectDocument(objectId)
            .then((doc) => {
                state.failedObjects.delete(objectId);
                upsertDocument(doc);
            })
            .catch((error) => {
                if (error.code === 'WPS_UNSUPPORTED') {
                    state.unsupportedObjects.add(objectId);
                    state.failedObjects.delete(objectId);
                    console.debug(LOG_PREFIX, '文件不支持 WPS 在线打开', { objectId });
                    return;
                }
                state.failedObjects.set(objectId, Date.now());
                state.stats.objectFailed += 1;
                state.lastError = error.message || String(error);
                warn('WPS 文档解析失败', error, { objectId });
            })
            .finally(() => {
                state.pendingObjects.delete(objectId);
                state.stats.resolving = Math.max(0, state.stats.resolving - 1);
                scheduleRender();
            });

        state.pendingObjects.set(objectId, promise);
    }

    function getPageWindow() {
        try {
            return typeof unsafeWindow !== 'undefined' && unsafeWindow
                ? unsafeWindow
                : window;
        } catch (error) {
            warn('读取页面 Window 失败', error);
            return window;
        }
    }

    function getAccessibleChildWindows(currentWindow) {
        const children = [];
        const seen = new Set();
        let doc = null;

        try {
            doc = currentWindow.document;
        } catch (error) {
            if (error.name !== 'SecurityError') {
                warn('读取页面 DOM 失败', error);
            }
            return children;
        }

        if (doc) {
            for (const frameElement of doc.querySelectorAll('iframe, frame')) {
                let child = null;
                try {
                    child = frameElement.contentWindow;
                } catch (error) {
                    if (error.name !== 'SecurityError') {
                        warn('读取 iframe 窗口失败', error);
                    }
                    continue;
                }
                if (child && !seen.has(child)) {
                    seen.add(child);
                    children.push(child);
                }
            }
        }

        let frameCollection = null;
        let frameCount = 0;
        try {
            frameCollection = currentWindow.frames;
            frameCount = Math.max(0, Number(frameCollection?.length) || 0);
        } catch (error) {
            if (error.name !== 'SecurityError') {
                warn('读取子页面列表失败', error);
            }
        }

        for (let index = 0; index < frameCount; index += 1) {
            let child = null;
            try {
                child = frameCollection[index];
            } catch (error) {
                if (error.name !== 'SecurityError') {
                    warn('按索引读取子页面失败', error, { index });
                }
            }
            if (!child && typeof frameCollection?.item === 'function') {
                try {
                    child = frameCollection.item(index);
                } catch (error) {
                    if (error.name !== 'SecurityError') {
                        warn('按 item 读取子页面失败', error, { index });
                    }
                }
            }
            if (child && !seen.has(child)) {
                seen.add(child);
                children.push(child);
            }
        }
        return children;
    }

    function findAccessibleFrameWindow(predicate, startWindow = getPageWindow()) {
        const visited = new Set();
        function walk(currentWindow) {
            if (!currentWindow || visited.has(currentWindow)) return null;
            visited.add(currentWindow);
            let result = null;
            try {
                result = predicate(currentWindow);
            } catch (error) {
                if (error.name !== 'SecurityError') {
                    warn('读取子页面配置失败', error);
                }
            }
            if (result) return result;
            for (const child of getAccessibleChildWindows(currentWindow)) {
                result = walk(child);
                if (result) return result;
            }
            return null;
        }
        return walk(startWindow);
    }

    function getAccessibleDocuments(startWindow = getPageWindow()) {
        const documents = [];
        const visited = new Set();

        function walk(currentWindow) {
            if (!currentWindow || visited.has(currentWindow)) return;
            visited.add(currentWindow);
            let doc = null;
            try {
                doc = currentWindow.document;
            } catch (error) {
                if (error.name !== 'SecurityError') {
                    warn('遍历页面文档失败', error);
                }
                return;
            }
            if (doc) documents.push(doc);
            for (const child of getAccessibleChildWindows(currentWindow)) {
                walk(child);
            }
        }

        walk(startWindow);
        return documents;
    }

    function getExtInfoFromDocumentFrames(objectId) {
        for (const doc of getAccessibleDocuments()) {
            for (const frameElement of doc.querySelectorAll('iframe[src], frame[src]')) {
                const rawSrc = frameElement.getAttribute('src') || '';
                if (!rawSrc.includes(objectId)) continue;
                try {
                    const url = new URL(rawSrc, doc.baseURI || window.location.href);
                    const ext = url.searchParams.get('ext');
                    if (!ext) continue;
                    const parsed = JSON.parse(ext);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        return parsed;
                    }
                } catch (error) {
                    warn('解析预览 ext 参数失败', error, { objectId });
                }
            }
        }
        return null;
    }

    function getWpsContext(fromV2, objectId) {
        const extInfo = {};
        const pageWindow = getPageWindow();
        if (typeof pageWindow._from !== 'undefined') extInfo._from_ = pageWindow._from;

        const frameExtInfo = objectId ? getExtInfoFromDocumentFrames(objectId) : null;
        if (frameExtInfo) Object.assign(extInfo, frameExtInfo);

        const frameContext = findAccessibleFrameWindow((frameWindow) => {
            const setting = frameWindow.AttachmentSetting;
            if (!setting) return null;
            const defaults = setting.defaults || {};
            const from = typeof frameWindow._from === 'undefined' ? '' : frameWindow._from;
            return {
                from,
                showWatermark: defaults.showDocWaterMark == 1, // eslint-disable-line eqeqeq
                studentName: defaults.username || '',
                studentLoginName: defaults.loginName || '',
                getTimeByDay: typeof frameWindow.getTimeByDay === 'function'
                    ? frameWindow.getTimeByDay.bind(frameWindow)
                    : null,
            };
        }, pageWindow);

        let watermarkText = '';
        if (frameContext) {
            if (frameContext.from !== '' && typeof extInfo._from_ === 'undefined') {
                extInfo._from_ = frameContext.from;
            }
            if (frameContext.showWatermark) {
                let timeText = '';
                try {
                    timeText = frameContext.getTimeByDay ? frameContext.getTimeByDay() : '';
                } catch (error) {
                    warn('生成文档水印时间失败', error);
                }
                watermarkText = (frameContext.studentName ? frameContext.studentName + ' ' : '') +
                    (frameContext.studentLoginName ? frameContext.studentLoginName + ' ' : '') +
                    timeText;
            }
        }
        if (fromV2) extInfo._fromV2_ = fromV2;
        return { extInfo, watermarkText };
    }

    function chooseWpsUrl(item) {
        const fields = ['originPlayUrl', 'playUrl', 'simplePlayUrl', 'playUrlCxOffice', 'simplePlayUrlCxOffice'];
        for (const field of fields) {
            const value = typeof item?.[field] === 'string' ? item[field] : '';
            const normalized = unwrapAndNormalizeUrl(value, window.location.href);
            if (normalized) return normalized;
        }
        return '';
    }

    async function resolveObjectDocument(objectId) {
        const hints = state.objectCandidates.get(objectId) || {};
        const { extInfo, watermarkText } = getWpsContext(hints.fromV2, objectId);
        const params = new URLSearchParams({
            objectId,
            extInfo: JSON.stringify(extInfo),
            watermarkText: watermarkText || '',
        });
        const apiUrl = new URL('/ananas/wpsview', window.location.origin);
        apiUrl.search = params.toString();

        let payload;
        try {
            payload = await fetchJson(apiUrl.href);
        } catch (error) {
            if (hints.directWpsUrl && isWpsDocumentUrl(hints.directWpsUrl)) {
                warn('WPS 接口不可用，改用页面已有链接', error, { objectId });
                return {
                    key: 'wps:' + objectId,
                    objectId,
                    title: hints.name || hints.chapterTitle || 'WPS 在线文档',
                    chapterTitle: hints.chapterTitle || '',
                    wpsUrl: hints.directWpsUrl,
                    fallbackUrl: '',
                    size: numberOrZero(hints.size),
                    pagenum: numberOrZero(hints.pagenum),
                    extension: hints.type || '',
                    source: 'wps-view',
                };
            }
            throw error;
        }

        if (!payload || payload.result !== true) {
            throw new Error('wpsview 请求未成功');
        }
        if (!Array.isArray(payload.data) || payload.data.length === 0) {
            const error = new Error('该文件没有可用的 WPS 在线文档');
            error.code = 'WPS_UNSUPPORTED';
            throw error;
        }
        const item = payload.data.find((entry) => String(entry.objectId || '').toLowerCase() === objectId) ||
            payload.data[0];
        const primaryUrl = chooseWpsUrl({
            ...item,
            playUrl: item.playUrl,
            originPlayUrl: item.originPlayUrl,
            simplePlayUrl: item.simplePlayUrl,
        });
        if (!primaryUrl) {
            throw new Error('wpsview 返回的文档地址无效');
        }
        const fallbackUrl = unwrapAndNormalizeUrl(item.playUrl, window.location.href) || '';
        const latestHints = state.objectCandidates.get(objectId) || hints;
        return {
            key: 'wps:' + objectId,
            objectId,
            title: latestHints.name || cleanText(item.name) || latestHints.chapterTitle || 'WPS 在线文档',
            chapterTitle: latestHints.chapterTitle || '',
            wpsUrl: primaryUrl,
            fallbackUrl: fallbackUrl && fallbackUrl !== primaryUrl ? fallbackUrl : '',
            size: numberOrZero(latestHints.size) || numberOrZero(item.size),
            pagenum: numberOrZero(latestHints.pagenum),
            extension: latestHints.type || extensionFromName(item.name || latestHints.name),
            source: 'wps-view',
        };
    }

    function extensionFromName(name) {
        const match = cleanText(name).match(/\.([a-z0-9]{2,6})$/i);
        return match ? '.' + match[1].toLowerCase() : '';
    }

    function extractBalancedJson(text, startIndex) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let index = startIndex; index < text.length; index += 1) {
            const char = text[index];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (char === '\\') {
                    escaped = true;
                } else if (char === '"') {
                    inString = false;
                }
                continue;
            }
            if (char === '"') {
                inString = true;
            } else if (char === '{') {
                depth += 1;
            } else if (char === '}') {
                depth -= 1;
                if (depth === 0) return text.slice(startIndex, index + 1);
            }
        }
        return '';
    }

    function recursiveWpsUrlCandidates(value, output, depth = 0) {
        if (depth > 12 || value === null || value === undefined) return;
        if (typeof value === 'string') {
            if (value.length <= 8_000 && /(?:wps\.cn|kdocs\.cn|wps\.com|cldisk\.com)/i.test(value)) {
                const matches = value.match(/https?:\/\/[^\s"'<>\\]+/gi) || [];
                for (const match of matches) output.add(decodeHtmlEntities(match));
            }
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) recursiveWpsUrlCandidates(item, output, depth + 1);
            return;
        }
        if (typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value)) {
            if (typeof child === 'string' && /url|href|link/i.test(key)) {
                const normalized = unwrapAndNormalizeUrl(child);
                if (normalized) output.add(normalized);
            }
            recursiveWpsUrlCandidates(child, output, depth + 1);
        }
    }

    function isDocumentMetadata(meta) {
        const module = cleanText(meta?.module).toLowerCase();
        const type = cleanText(meta?.type).toLowerCase();
        const name = cleanText(meta?.name);
        if (module.includes('insertdoc')) return true;
        if (type === 'document') return true;
        if (type && DOCUMENT_EXTENSION_RE.test(type.startsWith('.') ? type : '.' + type)) return true;
        return DOCUMENT_EXTENSION_RE.test(name);
    }

    function ingestArgScripts(doc, hints, attachmentMap) {
        for (const script of doc.querySelectorAll('script:not([src])')) {
            const text = script.textContent || '';
            if (!/mArg\s*=\s*\{/.test(text)) continue;
            const matches = text.matchAll(/mArg\s*=\s*\{/g);
            for (const match of matches) {
                const start = match.index + match[0].lastIndexOf('{');
                const jsonText = extractBalancedJson(text, start);
                if (!jsonText) continue;
                let data;
                try {
                    data = JSON.parse(jsonText);
                } catch (error) {
                    warn('无法解析 mArg 文档数据', error);
                    continue;
                }
                const attachments = Array.isArray(data?.attachments) ? data.attachments : [];
                for (const attachment of attachments) {
                    const property = attachment?.property || attachment || {};
                    const objectId = extractObjectId(
                        property.objectid || property.objectId || attachment.objectid || attachment.objectId,
                    );
                    if (!objectId) continue;
                    const meta = mergeMetadata(
                        attachmentMap.get(objectId),
                        metadataFromProperty(property, attachment),
                    );
                    const attachmentType = cleanText(attachment?.type).toLowerCase();
                    if (!isDocumentMetadata(meta) && attachmentType !== 'document') continue;
                    attachmentMap.set(objectId, meta);
                }
                const urlSet = new Set();
                recursiveWpsUrlCandidates(data, urlSet);
                for (const url of urlSet) {
                    addDirectWpsUrl(url, hints);
                }
            }
        }
    }

    function scanDocument(doc, hints = {}) {
        if (!doc || !doc.documentElement) return;
        const attachmentMap = new Map();

        const elementSelector = [
            'iframe[objectid]',
            'iframe[data-objectid]',
            '[data-objectid]',
            '[objectid]',
            'iframe.ans-attach-online',
            'iframe[data]',
        ].join(',');

        for (const element of doc.querySelectorAll(elementSelector)) {
            const rawData = element.getAttribute('data') || '';
            const dataHasObject =
                element.hasAttribute('objectid') ||
                element.hasAttribute('data-objectid') ||
                element.classList.contains('ans-attach-online') ||
                /^\s*\{/.test(rawData);
            const data = dataHasObject ? parseJsonAttribute(rawData, {
                source: 'element',
                objectId: element.getAttribute('objectid') || element.getAttribute('data-objectid') || '',
            }) : null;
            const objectId = extractObjectId(
                element.getAttribute('objectid') ||
                element.getAttribute('data-objectid') ||
                data?.objectid ||
                data?.objectId,
            );
            if (!objectId) continue;
            const elementClass = typeof element.className === 'string' ? element.className : '';
            const meta = mergeMetadata(
                attachmentMap.get(objectId),
                metadataFromProperty(data || {}, data || {}),
            );
            meta.module = cleanText(data?.module) || meta.module || '';
            meta.fromV2 = cleanText(data?._fromV2_) || meta.fromV2 || '';
            if (
                !/ans-attach-online|insertdoc/i.test(elementClass) &&
                !isDocumentMetadata(meta)
            ) {
                continue;
            }
            attachmentMap.set(objectId, meta);
        }

        ingestArgScripts(doc, hints, attachmentMap);

        for (const [objectId, meta] of attachmentMap) {
            addObjectCandidate(objectId, {
                ...meta,
                chapterTitle: hints.chapterTitle || meta.chapterTitle || '',
            });
        }

        for (const element of doc.querySelectorAll('a[href], [data-url], [data-href]')) {
            for (const attribute of ['href', 'data-url', 'data-href']) {
                const rawUrl = element.getAttribute(attribute);
                if (!rawUrl) continue;
                const normalized = unwrapAndNormalizeUrl(rawUrl, hints.baseUrl);
                if (!normalized) continue;
                addDirectWpsUrl(normalized, {
                    ...hints,
                    name: cleanText(element.getAttribute('title') || element.textContent),
                    baseUrl: hints.baseUrl,
                });
            }
        }

        const inlineText = Array.from(doc.querySelectorAll('script:not([src])'))
            .map((script) => script.textContent || '')
            .join('\n');
        if (/(?:wps\.cn|kdocs\.cn|wps\.com|cldisk\.com)/i.test(inlineText)) {
            const urls = inlineText.match(/https?:\/\/[^\s"'<>\\]+/gi) || [];
            for (const rawUrl of urls) {
                const normalized = unwrapAndNormalizeUrl(rawUrl, hints.baseUrl);
                if (normalized) addDirectWpsUrl(normalized, hints);
            }
        }
    }

    function attachDocumentObserver(doc) {
        if (!doc || state.observedDocuments.has(doc)) return;
        state.observedDocuments.add(doc);
        const target = doc.documentElement;
        if (!target) return;
        const observer = new MutationObserver(() => scheduleScan());
        observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'data', 'objectid', 'data-objectid', 'href'],
        });
    }

    function scanAccessibleFrames() {
        const visited = new Set();
        const currentChapterId = detectCurrentChapterId();
        const chapterTitle = state.chapterTitles.get(currentChapterId) || '';

        function walk(currentWindow) {
            if (!currentWindow || visited.has(currentWindow)) return;
            visited.add(currentWindow);

            let doc;
            try {
                doc = currentWindow.document;
            } catch (error) {
                if (error.name !== 'SecurityError') {
                    warn('无法读取子页面 DOM', error);
                }
                return;
            }
            if (!doc || !doc.documentElement) return;

            scanDocument(doc, {
                chapterTitle: currentWindow === window ? '' : chapterTitle,
                baseUrl: currentWindow.location.href,
            });
            attachDocumentObserver(doc);

            for (const child of getAccessibleChildWindows(currentWindow)) {
                walk(child);
            }
        }

        walk(window);
    }

    function refreshCourseMetadata() {
        const nextTitles = new Map();
        const nextOrder = [];
        const visitedDocs = new Set();

        function inspectDocument(doc) {
            if (!doc || visitedDocs.has(doc)) return;
            visitedDocs.add(doc);
            for (const element of doc.querySelectorAll('a[href], [onclick]')) {
                const candidates = [
                    element.getAttribute('href') || '',
                    element.getAttribute('onclick') || '',
                ];
                for (const candidate of candidates) {
                    if (!candidate.includes('getTeacherAjax')) continue;
                    const regex = new RegExp(TREE_LINK_RE.source, 'gi');
                    for (const match of candidate.matchAll(regex)) {
                        const knowledgeId = match[3];
                        const title = cleanText(
                            element.getAttribute('title') ||
                            element.textContent ||
                            knowledgeId,
                        );
                        if (!nextTitles.has(knowledgeId)) nextOrder.push(knowledgeId);
                        if (title && (!nextTitles.get(knowledgeId) || title.length > nextTitles.get(knowledgeId).length)) {
                            nextTitles.set(knowledgeId, title);
                        }
                        if (!state.cardsTemplate) {
                            state.cardsTemplate = {
                                courseId: match[1],
                                classId: match[2],
                            };
                        }
                    }
                }
            }
            for (const frameElement of doc.querySelectorAll('iframe[src]')) {
                const rawSrc = frameElement.getAttribute('src') || '';
                if (!/\/knowledge\/cards/i.test(rawSrc)) continue;
                try {
                    const url = new URL(rawSrc, doc.baseURI || window.location.href);
                    const chapterId = url.searchParams.get('knowledgeid') || url.searchParams.get('chapterId') || '';
                    if (chapterId) state.currentChapterId = chapterId;
                    state.cardsTemplate = {
                        ...(state.cardsTemplate || {}),
                        url: url.href,
                        cpi: url.searchParams.get('cpi') || state.cardsTemplate?.cpi || '',
                        courseId: url.searchParams.get('courseid') ||
                            state.cardsTemplate?.courseId || '',
                        classId: url.searchParams.get('clazzid') ||
                            state.cardsTemplate?.classId || '',
                    };
                } catch (error) {
                    warn('无法解析章节 iframe 地址', error, rawSrc);
                }
            }
        }

        inspectDocument(document);
        for (const frameWindow of getAccessibleChildWindows(window)) {
            let frameDoc = null;
            try {
                frameDoc = frameWindow.document;
            } catch (error) {
                if (error.name !== 'SecurityError') {
                    warn('无法读取课程目录 iframe', error);
                }
                continue;
            }
            inspectDocument(frameDoc);
        }

        if (nextTitles.size > 0) {
            state.chapterTitles = nextTitles;
            state.chapterOrder = nextOrder.slice(0, MAX_TREE_NODES);
        }
    }

    function detectCurrentChapterId() {
        const iframe = Array.from(document.querySelectorAll('iframe[src]')).find((element) =>
            /\/knowledge\/cards/i.test(element.getAttribute('src') || ''),
        );
        if (!iframe) return state.currentChapterId;
        try {
            const url = new URL(iframe.getAttribute('src'), document.baseURI);
            return url.searchParams.get('knowledgeid') || url.searchParams.get('chapterId') || state.currentChapterId;
        } catch (error) {
            warn('无法识别当前章节 ID', error);
            return state.currentChapterId;
        }
    }

    function buildCardsUrl(chapterId) {
        if (state.cardsTemplate?.url) {
            const url = new URL(state.cardsTemplate.url);
            url.searchParams.set('knowledgeid', chapterId);
            url.searchParams.set('num', '0');
            return url.href;
        }
        if (state.cardsTemplate?.courseId && state.cardsTemplate?.classId) {
            const url = new URL('/mooc-ans/knowledge/cards', window.location.origin);
            url.searchParams.set('clazzid', state.cardsTemplate.classId);
            url.searchParams.set('courseid', state.cardsTemplate.courseId);
            url.searchParams.set('knowledgeid', chapterId);
            url.searchParams.set('num', '0');
            url.searchParams.set('ut', 's');
            url.searchParams.set('cpi', state.cardsTemplate.cpi || '0');
            return url.href;
        }
        const currentUrl = new URL(window.location.href);
        const classId = currentUrl.searchParams.get('clazzid') || currentUrl.searchParams.get('clazzId');
        const courseId = currentUrl.searchParams.get('courseId') || currentUrl.searchParams.get('courseid');
        if (!classId || !courseId) {
            throw new Error('未找到课程或班级参数');
        }
        const url = new URL('/mooc-ans/knowledge/cards', window.location.origin);
        url.searchParams.set('clazzid', classId);
        url.searchParams.set('courseid', courseId);
        url.searchParams.set('knowledgeid', chapterId);
        url.searchParams.set('num', '0');
        url.searchParams.set('ut', 's');
        url.searchParams.set('cpi', currentUrl.searchParams.get('cpi') || '0');
        return url.href;
    }

    async function runWithConcurrency(items, concurrency, worker) {
        let nextIndex = 0;
        const workerCount = Math.min(concurrency, items.length);
        const workers = Array.from({ length: workerCount }, async () => {
            while (nextIndex < items.length) {
                const index = nextIndex;
                nextIndex += 1;
                await worker(items[index], index);
            }
        });
        await Promise.all(workers);
    }

    async function scanEntireCourse() {
        if (state.scanningTree) return;
        refreshCourseMetadata();
        const chapterIds = state.chapterOrder.slice();
        if (chapterIds.length === 0) {
            state.lastError = '当前页面没有发现课程章节';
            warn(state.lastError);
            render();
            return;
        }

        state.scanningTree = true;
        const token = ++state.scanToken;
        state.stats.chapterTotal = chapterIds.length;
        state.stats.chapterDone = 0;
        state.stats.chapterFailed = 0;
        state.stats.objectFailed = 0;
        state.failedObjects.clear();
        state.unsupportedObjects.clear();
        state.lastError = '';
        render();

        await runWithConcurrency(chapterIds, TREE_CONCURRENCY, async (chapterId) => {
            if (token !== state.scanToken) return;
            try {
                const cardsUrl = buildCardsUrl(chapterId);
                const html = await fetchHtml(cardsUrl);
                const parsed = new DOMParser().parseFromString(html, 'text/html');
                scanDocument(parsed, {
                    chapterTitle: state.chapterTitles.get(chapterId) || '',
                    baseUrl: cardsUrl,
                });
            } catch (error) {
                state.stats.chapterFailed += 1;
                state.lastError = error.message || String(error);
                warn('扫描章节失败', error, {
                    chapterId,
                    chapterTitle: state.chapterTitles.get(chapterId) || '',
                });
            } finally {
                state.stats.chapterDone += 1;
                updateStatusOnly();
            }
        });

        if (token === state.scanToken) {
            state.scanningTree = false;
            render();
        }
        await sleep(0);
    }

    function scheduleScan() {
        if (state.scanTimer) window.clearTimeout(state.scanTimer);
        state.scanTimer = window.setTimeout(() => {
            state.scanTimer = 0;
            refreshCourseMetadata();
            scanAccessibleFrames();
            updateStatusOnly();
        }, 250);
    }

    function scheduleRender() {
        if (state.renderTimer) return;
        state.renderTimer = window.setTimeout(() => {
            state.renderTimer = 0;
            render();
        }, 80);
    }

    function formatBytes(bytes) {
        const value = numberOrZero(bytes);
        if (!value) return '';
        if (value < 1024) return value + ' B';
        if (value < 1024 * 1024) return (value / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
        return (value / 1024 / 1024).toFixed(2).replace(/\.?0+$/, '') + ' MB';
    }

    function normalizeDownloadUrl(rawValue) {
        if (!rawValue || typeof rawValue !== 'string') return '';
        const cleaned = decodeHtmlEntities(rawValue.trim());
        if (!cleaned) return '';
        try {
            const url = new URL(cleaned, window.location.href);
            if (!/^https?:$/i.test(url.protocol)) return '';
            return url.href;
        } catch (error) {
            warn('下载地址无效', error);
            return '';
        }
    }

    function sanitizeFilename(name, fallbackExtension) {
        let filename = cleanText(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
        if (!filename) filename = '学习通文档';
        if (!/\.[a-z0-9]{2,6}$/i.test(filename) && fallbackExtension) {
            const extension = fallbackExtension.startsWith('.') ? fallbackExtension : '.' + fallbackExtension;
            filename += extension;
        }
        return filename.slice(0, 180);
    }

    function clickDownloadLink(url, filename) {
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        (ui?.shadow || document.body).appendChild(link);
        link.click();
        link.remove();
    }

    function downloadBlob(blob, filename) {
        const objectUrl = URL.createObjectURL(blob);
        clickDownloadLink(objectUrl, filename);
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    }

    function gmDownload(url, filename) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest !== 'function') {
                reject(new Error('GM_xmlhttpRequest 不可用'));
                return;
            }
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType: 'blob',
                headers: {
                    Referer: window.location.href,
                },
                onload(response) {
                    if (response.status < 200 || response.status >= 300) {
                        reject(new Error(`下载请求失败: HTTP ${response.status}`));
                        return;
                    }
                    const body = response.response instanceof Blob
                        ? response.response
                        : new Blob([response.response || response.responseText || '']);
                    downloadBlob(body, filename);
                    resolve();
                },
                onerror(response) {
                    reject(new Error(response?.error || '下载请求网络错误'));
                },
                ontimeout() {
                    reject(new Error('下载请求超时'));
                },
            });
        });
    }

    async function resolveDownloadUrl(doc) {
        if (doc.downloadUrl) return doc.downloadUrl;
        if (!doc.objectId) return '';
        const statusUrl = new URL(
            `/ananas/status/${encodeURIComponent(doc.objectId)}?flag=normal`,
            window.location.origin,
        );
        const payload = await fetchJson(statusUrl.href);
        const downloadUrl = normalizeDownloadUrl(payload?.download) ||
            normalizeDownloadUrl(payload?.http) ||
            '';
        if (!downloadUrl) {
            throw new Error('状态接口没有返回原文件下载地址');
        }
        doc.downloadUrl = downloadUrl;
        if (payload?.filename && (!doc.title || doc.title === 'WPS 在线文档')) {
            doc.title = cleanText(payload.filename);
        }
        if (payload?.length && !doc.size) {
            doc.size = numberOrZero(payload.length);
        }
        if (payload?.pagenum && !doc.pagenum) {
            doc.pagenum = numberOrZero(payload.pagenum);
        }
        return downloadUrl;
    }

    async function downloadDocument(doc, button) {
        const originalContent = Array.from(button.childNodes).map((node) => node.cloneNode(true));
        button.disabled = true;
        setButtonContent(button, 'download', '获取链接...');
        try {
            const url = await resolveDownloadUrl(doc);
            if (!url) {
                showToast('该文档没有原文件下载地址');
                return;
            }
            const filename = sanitizeFilename(doc.title || '学习通文档', doc.extension);
            if (typeof GM_xmlhttpRequest === 'function') {
                try {
                    await gmDownload(url, filename);
                    showToast('已开始下载');
                } catch (gmError) {
                    warn('GM 下载失败，改用浏览器直链', gmError, {
                        objectId: doc.objectId,
                    });
                    clickDownloadLink(url, filename);
                    showToast('已开始下载');
                }
            } else {
                clickDownloadLink(url, filename);
                showToast('已开始下载');
            }
            render();
        } catch (error) {
            warn('下载文档失败', error, {
                objectId: doc.objectId,
                title: doc.title,
            });
            showToast('下载失败');
        } finally {
            button.disabled = false;
            button.replaceChildren(...originalContent);
        }
    }

    function createIcon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        svg.classList.add('cx-icon');
        if (name === 'external') {
            svg.innerHTML =
                '<path d="M15 3h6v6"/><path d="M10 14 21 3"/>' +
                '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>';
        } else if (name === 'copy') {
            svg.innerHTML =
                '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>' +
                '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>';
        } else if (name === 'refresh') {
            svg.innerHTML =
                '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>' +
                '<path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/>' +
                '<path d="M16 16h5v5"/>';
        } else if (name === 'download') {
            svg.innerHTML =
                '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/>' +
                '<path d="M5 21h14"/>';
        } else {
            svg.innerHTML = '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5Z"/><path d="M8 7h8"/>';
        }
        return svg;
    }

    function setButtonContent(button, iconName, text) {
        button.replaceChildren();
        button.append(createIcon(iconName), document.createTextNode(text));
    }

    async function copyText(text) {
        try {
            await navigator.clipboard.writeText(text);
            showToast('已复制');
            return;
        } catch (error) {
            warn('剪贴板接口不可用，使用兼容方式', error);
        }
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        (ui?.shadow || document.body).appendChild(textarea);
        textarea.select();
        let copied = false;
        try {
            copied = document.execCommand('copy');
        } catch (error) {
            warn('复制失败', error);
        } finally {
            textarea.remove();
        }
        showToast(copied ? '已复制' : '复制失败');
    }

    function openUrl(url, fallbackUrl) {
        const primary = unwrapAndNormalizeUrl(url);
        const fallback = unwrapAndNormalizeUrl(fallbackUrl);
        const target = primary || fallback;
        if (!target) {
            showToast('文档地址无效');
            return;
        }
        const link = document.createElement('a');
        link.href = target;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        (ui?.shadow || document.body).appendChild(link);
        link.click();
        link.remove();
    }

    let toastTimer = 0;
    function showToast(message) {
        if (!ui?.toast) return;
        ui.toast.textContent = message;
        ui.toast.classList.add('visible');
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => ui.toast.classList.remove('visible'), 1600);
    }

    function buildUi() {
        const existing = document.getElementById('cx-wps-documents-root');
        if (existing) existing.remove();

        const host = document.createElement('div');
        host.id = 'cx-wps-documents-root';
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { all: initial; }
                * { box-sizing: border-box; }
                .cx-button, .cx-panel, .cx-toast {
                    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
                }
                .cx-launch {
                    position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
                    height: 44px; padding: 0 14px; border: 0; border-radius: 8px;
                    background: #1769d2; color: #fff; box-shadow: 0 4px 16px rgba(20, 56, 98, .28);
                    display: inline-flex; align-items: center; gap: 8px; cursor: pointer;
                    font-size: 14px; font-weight: 650; letter-spacing: 0;
                }
                .cx-launch:hover { background: #0f5bbd; }
                .cx-launch:focus-visible, button:focus-visible { outline: 2px solid #79aef3; outline-offset: 2px; }
                .cx-badge {
                    min-width: 21px; height: 21px; padding: 0 6px; border-radius: 11px;
                    background: rgba(255,255,255,.22); display: inline-flex; align-items: center;
                    justify-content: center; font-size: 12px; line-height: 1;
                }
                .cx-panel {
                    position: fixed; right: 18px; bottom: 72px; z-index: 2147483646;
                    width: 440px; max-width: calc(100vw - 24px); max-height: min(72vh, 680px);
                    display: none; flex-direction: column; overflow: hidden;
                    color: #1c2733; background: #fff; border: 1px solid #d8e0e8;
                    border-radius: 8px; box-shadow: 0 18px 55px rgba(21, 43, 67, .26);
                }
                .cx-panel.open { display: flex; }
                .cx-head {
                    padding: 14px 16px 12px; display: flex; align-items: center; gap: 10px;
                    border-bottom: 1px solid #e6ebf0; background: #f8fafc;
                }
                .cx-title { flex: 1; margin: 0; font-size: 16px; line-height: 1.3; font-weight: 700; letter-spacing: 0; }
                .cx-close, .cx-icon-button {
                    width: 30px; height: 30px; padding: 0; border: 0; border-radius: 6px;
                    background: transparent; color: #536170; cursor: pointer; display: inline-flex;
                    align-items: center; justify-content: center; font-size: 20px; line-height: 1;
                }
                .cx-close:hover, .cx-icon-button:hover { background: #e9eef3; }
                .cx-toolbar {
                    display: flex; align-items: center; gap: 8px; padding: 10px 14px;
                    border-bottom: 1px solid #e8edf2; background: #fff;
                }
                .cx-primary, .cx-secondary, .cx-row-button {
                    border: 1px solid transparent; border-radius: 6px; cursor: pointer;
                    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
                    font-family: inherit; font-weight: 600; letter-spacing: 0; white-space: nowrap;
                }
                .cx-primary { height: 34px; padding: 0 12px; color: #fff; background: #1769d2; font-size: 13px; }
                .cx-primary:hover { background: #0f5bbd; }
                .cx-primary:disabled, .cx-secondary:disabled, .cx-row-button:disabled { opacity: .48; cursor: default; }
                .cx-secondary { height: 34px; padding: 0 11px; color: #344454; background: #fff; border-color: #ccd6e0; font-size: 13px; }
                .cx-secondary:hover:not(:disabled) { background: #f3f6f9; }
                .cx-status {
                    padding: 9px 14px; color: #526170; font-size: 12px; line-height: 1.5;
                    border-bottom: 1px solid #edf0f3; background: #fbfcfd;
                }
                .cx-status.error { color: #9b3c32; }
                .cx-list { min-height: 92px; overflow: auto; padding: 10px 12px 12px; }
                .cx-empty { padding: 32px 16px; color: #7b8793; text-align: center; font-size: 13px; }
                .cx-item {
                    padding: 11px 12px; margin-bottom: 8px; border: 1px solid #dde5ec; border-radius: 7px;
                    background: #fff;
                }
                .cx-item:last-child { margin-bottom: 0; }
                .cx-item-title {
                    color: #182431; font-size: 14px; line-height: 1.45; font-weight: 650;
                    overflow-wrap: anywhere; letter-spacing: 0;
                }
                .cx-meta { margin-top: 3px; color: #73808c; font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
                .cx-actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 9px; }
                .cx-row-button { height: 30px; padding: 0 10px; font-size: 12px; }
                .cx-row-button.open { color: #fff; background: #14815f; }
                .cx-row-button.open:hover { background: #0f6c50; }
                .cx-row-button.download { color: #fff; background: #1769d2; }
                .cx-row-button.download:hover { background: #0f5bbd; }
                .cx-row-button.copy { color: #2f465b; background: #f4f7fa; border-color: #d8e0e7; }
                .cx-row-button.copy:hover { background: #eaf0f5; }
                .cx-icon { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: 0 0 auto; }
                .cx-toast {
                    position: fixed; right: 20px; bottom: 72px; z-index: 2147483648;
                    padding: 9px 13px; border-radius: 6px; background: #1f2d3a; color: #fff;
                    font-size: 13px; opacity: 0; transform: translateY(8px); pointer-events: none;
                    transition: opacity .16s ease, transform .16s ease; display: none;
                }
                .cx-toast.visible { opacity: 1; transform: translateY(0); }
                @media (max-width: 520px) {
                    .cx-panel { right: 12px; bottom: 68px; }
                    .cx-launch { right: 12px; bottom: 12px; }
                    .cx-toast { right: 14px; bottom: 68px; }
                }
            </style>
            <button class="cx-button cx-launch" type="button" aria-expanded="false">
                <span class="cx-launch-label">WPS 文档</span>
                <span class="cx-badge">0</span>
            </button>
            <section class="cx-button cx-panel" role="dialog" aria-label="WPS 在线文档">
                <div class="cx-head">
                    <h2 class="cx-title">WPS 在线文档</h2>
                    <button class="cx-close" type="button" aria-label="关闭">×</button>
                </div>
                <div class="cx-toolbar">
                    <button class="cx-primary cx-scan-all" type="button"></button>
                    <button class="cx-secondary cx-copy-all" type="button"></button>
                </div>
                <div class="cx-status" role="status"></div>
                <div class="cx-list"></div>
            </section>
            <div class="cx-toast" role="status" aria-live="polite"></div>
        `;

        const launch = shadow.querySelector('.cx-launch');
        const badge = shadow.querySelector('.cx-badge');
        setButtonContent(launch, 'document', 'WPS 文档');
        launch.appendChild(badge);

        ui = {
            host,
            shadow,
            launch,
            panel: shadow.querySelector('.cx-panel'),
            badge,
            close: shadow.querySelector('.cx-close'),
            scanAll: shadow.querySelector('.cx-scan-all'),
            copyAll: shadow.querySelector('.cx-copy-all'),
            status: shadow.querySelector('.cx-status'),
            list: shadow.querySelector('.cx-list'),
            toast: shadow.querySelector('.cx-toast'),
        };

        setButtonContent(ui.scanAll, 'refresh', '扫描整门课程');
        setButtonContent(ui.copyAll, 'copy', '复制全部链接');
        ui.launch.addEventListener('click', () => {
            const open = !ui.panel.classList.contains('open');
            ui.panel.classList.toggle('open', open);
            ui.launch.setAttribute('aria-expanded', String(open));
            if (open) {
                scheduleScan();
                render();
                ui.panel.querySelector('.cx-list')?.scrollTo(0, 0);
            }
        });
        ui.close.addEventListener('click', () => {
            ui.panel.classList.remove('open');
            ui.launch.setAttribute('aria-expanded', 'false');
            ui.launch.focus();
        });
        ui.scanAll.addEventListener('click', () => {
            scanEntireCourse();
        });
        ui.copyAll.addEventListener('click', () => {
            const lines = Array.from(state.documents.values()).map((doc) => `${doc.title}\t${doc.wpsUrl}`);
            if (lines.length === 0) return;
            copyText(lines.join('\n'));
        });

        document.documentElement.appendChild(host);
    }

    function statusText() {
        const ready = state.documents.size;
        const resolving = state.pendingObjects.size;
        const parts = [`已找到 ${ready} 份 WPS 文档`];
        if (resolving > 0) parts.push(`正在解析 ${resolving} 份`);
        if (state.scanningTree) {
            parts.push(`整课扫描 ${state.stats.chapterDone}/${state.stats.chapterTotal}`);
        } else if (state.stats.chapterTotal > 0 && state.stats.chapterDone === state.stats.chapterTotal) {
            parts.push(`已扫描 ${state.stats.chapterTotal} 个章节`);
        }
        if (state.stats.chapterFailed > 0) parts.push(`${state.stats.chapterFailed} 个章节失败`);
        if (state.failedObjects.size > 0) parts.push(`${state.failedObjects.size} 份解析失败`);
        return parts.join(' · ');
    }

    function updateStatusOnly() {
        if (ui) {
            const resolvingNow = state.pendingObjects.size;
            const text = statusText();
            ui.status.textContent = text;
            ui.status.classList.toggle('error', Boolean(state.lastError));
        }
    }

    function createDocumentItem(doc) {
        const item = document.createElement('article');
        item.className = 'cx-item';
        item.dataset.key = doc.key;

        const title = document.createElement('div');
        title.className = 'cx-item-title';
        title.textContent = doc.title;

        const metaParts = [];
        if (doc.chapterTitle) metaParts.push(doc.chapterTitle);
        if (doc.extension) metaParts.push(doc.extension.replace(/^\./, '').toUpperCase());
        if (doc.pagenum) metaParts.push(doc.pagenum + ' 页');
        const size = formatBytes(doc.size);
        if (size) metaParts.push(size);
        const meta = document.createElement('div');
        meta.className = 'cx-meta';
        meta.textContent = metaParts.join(' · ');

        const actions = document.createElement('div');
        actions.className = 'cx-actions';
        const openButton = document.createElement('button');
        openButton.type = 'button';
        openButton.className = 'cx-row-button open';
        setButtonContent(openButton, 'external', '打开 WPS');
        openButton.addEventListener('click', () => openUrl(doc.wpsUrl, doc.fallbackUrl));
        actions.append(openButton);
        if (doc.objectId) {
            const downloadButton = document.createElement('button');
            downloadButton.type = 'button';
            downloadButton.className = 'cx-row-button download';
            setButtonContent(downloadButton, 'download', '下载原文件');
            downloadButton.addEventListener('click', () => downloadDocument(doc, downloadButton));
            actions.append(downloadButton);
        }
        const copyButton = document.createElement('button');
        copyButton.type = 'button';
        copyButton.className = 'cx-row-button copy';
        setButtonContent(copyButton, 'copy', '复制链接');
        copyButton.addEventListener('click', () => copyText(doc.wpsUrl));
        actions.append(copyButton);

        item.append(title);
        if (meta.textContent) item.append(meta);
        item.append(actions);
        return item;
    }

    function render() {
        if (!ui) return;
        const docs = Array.from(state.documents.values()).sort((a, b) => {
            const chapterA = state.chapterOrder.indexOf(a.objectId || '');
            const chapterB = state.chapterOrder.indexOf(b.objectId || '');
            return (a.chapterTitle || '').localeCompare(b.chapterTitle || '', 'zh-CN') ||
                (chapterA - chapterB) ||
                a.title.localeCompare(b.title, 'zh-CN');
        });

        ui.badge.textContent = String(docs.length);
        ui.status.textContent = statusText();
        ui.status.classList.toggle('error', Boolean(state.lastError));
        ui.scanAll.disabled = state.scanningTree;
        ui.copyAll.disabled = docs.length === 0;

        const list = ui.list;
        const previousScroll = list.scrollTop;
        list.replaceChildren();
        if (docs.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'cx-empty';
            empty.textContent = '未发现 WPS 在线文档';
            list.append(empty);
            return;
        }
        const fragment = document.createDocumentFragment();
        for (const doc of docs) fragment.append(createDocumentItem(doc));
        list.append(fragment);
        list.scrollTop = previousScroll;
    }

    function init() {
        if (document.getElementById('cx-wps-documents-root')) return;
        buildUi();
        document.addEventListener('load', (event) => {
            if (event.target instanceof HTMLIFrameElement) scheduleScan();
        }, true);
        scheduleScan();
        window.setTimeout(scheduleScan, 1200);
        window.setTimeout(scheduleScan, 2600);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
