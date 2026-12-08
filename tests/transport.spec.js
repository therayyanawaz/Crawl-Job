/** W13 — outbound trust boundaries. */
const tests = [];

tests.push({
    name: 'non-HTTP schemes and private hosts are refused',
    run: async () => {
        const { validateOutboundUrl } = await import('../dist/providers/_http.js');
        for (const bad of ['file:///etc/passwd', 'ftp://example.com/x', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://169.254.169.254/latest', 'http://[::1]/']) {
            let threw = false;
            try { validateOutboundUrl(bad); } catch { threw = true; }
            if (!threw) throw new Error('accepted ' + bad);
        }
        const ok = validateOutboundUrl('https://boards.greenhouse.io/acme');
        if (ok.hostname !== 'boards.greenhouse.io') throw new Error('rejected a public URL');
    },
});

tests.push({
    name: 'a response larger than the cap is rejected, not truncated',
    run: async () => {
        const { readCapped, ResponseTooLargeError } = await import('../dist/providers/_http.js');
        const big = new Response('x'.repeat(50));
        let threw = false;
        try { await readCapped(big, 10); } catch (err) { threw = err instanceof ResponseTooLargeError; }
        if (!threw) throw new Error('oversized body accepted');
        const small = await readCapped(new Response('hello'), 10);
        if (small !== 'hello') throw new Error('small body read incorrectly');
    },
});

tests.push({
    name: 'a redirect to a private address is refused, and a public one is followed',
    run: async () => {
        const realFetch = globalThis.fetch;
        const { fetchWithTimeout } = await import('../dist/providers/_http.js');
        try {
            globalThis.fetch = async (target) => {
                const url = String(target);
                if (url.includes('evil')) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
                if (url.includes('start')) return new Response(null, { status: 302, headers: { location: 'https://public.example/end' } });
                return new Response('ok', { status: 200 });
            };
            let blocked = false;
            try { await fetchWithTimeout('https://public.example/evil'); } catch (err) { blocked = /private|SSRF/i.test(String(err.message)); }
            if (!blocked) throw new Error('redirect to private host not blocked');
            const followed = await fetchWithTimeout('https://public.example/start');
            if (!followed.ok) throw new Error('public redirect not followed');
        } finally { globalThis.fetch = realFetch; }
    },
});

tests.push({
    name: 'an HTTPS downgrade redirect is refused',
    run: async () => {
        const realFetch = globalThis.fetch;
        const { fetchWithTimeout } = await import('../dist/providers/_http.js');
        try {
            globalThis.fetch = async () => new Response(null, { status: 301, headers: { location: 'http://public.example/x' } });
            let downgraded = false;
            try { await fetchWithTimeout('https://public.example/x'); } catch (err) { downgraded = /downgrade/i.test(String(err.message)); }
            if (!downgraded) throw new Error('downgrade allowed');
        } finally { globalThis.fetch = realFetch; }
    },
});

tests.push({
    name: 'the redirect chain is bounded',
    run: async () => {
        const realFetch = globalThis.fetch;
        const { fetchWithTimeout } = await import('../dist/providers/_http.js');
        try {
            globalThis.fetch = async (target) => new Response(null, { status: 302, headers: { location: String(target) + '/next' } });
            let bounded = false;
            try { await fetchWithTimeout('https://public.example/a', { maxRedirects: 2 }); } catch (err) { bounded = /too many redirects/i.test(String(err.message)); }
            if (!bounded) throw new Error('unbounded redirect loop');
        } finally { globalThis.fetch = realFetch; }
    },
});

tests.push({
    name: 'fetchJson refuses a non-JSON content type instead of parsing HTML',
    run: async () => {
        const realFetch = globalThis.fetch;
        const { fetchJson } = await import('../dist/providers/_http.js');
        try {
            globalThis.fetch = async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
            let refused = false;
            try { await fetchJson('https://public.example/page'); } catch (err) { refused = /JSON response/i.test(String(err.message)); }
            if (!refused) throw new Error('HTML parsed as JSON');
        } finally { globalThis.fetch = realFetch; }
    },
});

export default tests;
