/** W14 — credentials do not reach logs or child processes. */
const tests = [];

tests.push({
    name: 'secret-bearing environment variables are withheld',
    run: async () => {
        const { scrubbedEnv, isSensitiveEnvKey } = await import('../dist/utils/redact.js');
        const env = scrubbedEnv({ PATH: '/usr/bin', HOME: '/home/x', SERPER_API_KEY: 's', PGPASSWORD: 'p', AWS_SECRET_ACCESS_KEY: 'a', GITHUB_TOKEN: 'g', NORMAL: 'ok' });
        if (env.PATH !== '/usr/bin') throw new Error('PATH was dropped');
        if (env.NORMAL !== 'ok') throw new Error('ordinary variable dropped');
        for (const key of ['SERPER_API_KEY', 'PGPASSWORD', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN']) {
            if (key in env) throw new Error(key + ' leaked to the child');
            if (!isSensitiveEnvKey(key)) throw new Error(key + ' not classified as sensitive');
        }
    },
});

tests.push({
    name: 'tokens and query keys are masked in log text',
    run: async () => {
        const { redactText } = await import('../dist/utils/redact.js');
        const out = redactText('Authorization: Bearer abc.def-123 and https://x.test/a?api_key=SECRETVALUE&b=1 plus ghp_abcdefghijklmnop');
        if (out.includes('abc.def-123')) throw new Error('bearer token leaked');
        if (out.includes('SECRETVALUE')) throw new Error('query key leaked');
        if (out.includes('ghp_abcdefghijklmnop')) throw new Error('github token leaked');
        if (!out.includes('b=1')) throw new Error('benign parameter removed');
    },
});

tests.push({
    name: 'a shell interpreter is refused unless explicitly enabled',
    run: async () => {
        const { default: provider } = await import('../dist/providers/local-parser.js');
        const entry = { name: 'x', script: 'run.sh', interpreter: 'bash', careers_url: 'https://e.test' };
        delete process.env.ALLOW_LOCAL_SHELL;
        const jobs = await provider.fetch({ projectRoot: process.cwd(), entry });
        if (jobs.length !== 0) throw new Error('bash executed without opt-in');
    },
});

export default tests;
