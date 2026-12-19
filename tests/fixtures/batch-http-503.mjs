// Loaded only by the batch CLI failure test. No URL ever reaches a transport.
globalThis.fetch = async (url) => {
    console.log(`fixture-fetch: ${String(url)}`);
    return new Response(null, { status: 503 });
};
