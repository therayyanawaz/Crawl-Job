/** Hermes catalog providers in the runtime bridge: HTTP routes resolve,
 *  catalog-only providers fail closed, keys stay provider-scoped. */

const tests = [];

const SAVED = [
    'MODEL_ID', 'NOVITA_API_KEY', 'OPENCODE_GO_API_KEY', 'MINIMAX_CN_API_KEY',
    'DASHSCOPE_API_KEY', 'KIMI_CN_API_KEY',
];

function withEnv(assignments, fn) {
    const prev = new Map();
    for (const name of SAVED) prev.set(name, process.env[name]);
    for (const [name, value] of Object.entries(assignments)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    try {
        return fn();
    } finally {
        for (const [name, value] of prev) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

tests.push({
    name: 'hermes HTTP provider resolves with its own key and base URL',
    run: async () => {
        const bridge = await import('../dist/utils/modelSelectBridge.js');
        withEnv({ MODEL_ID: 'novita/deepseek-ai/DeepSeek-V4-Flash', NOVITA_API_KEY: 'nv-key' }, () => {
            const cfg = bridge.loadLLMConfig();
            if (cfg.provider !== 'novita') throw new Error('provider=' + cfg.provider);
            if (cfg.modelName !== 'deepseek-ai/DeepSeek-V4-Flash') throw new Error('model=' + cfg.modelName);
            if (cfg.apiKey !== 'nv-key') throw new Error('key not resolved from NOVITA_API_KEY');
            if (!cfg.baseUrl.includes('novita')) throw new Error('base=' + cfg.baseUrl);
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
        });
    },
});

tests.push({
    name: 'hermes anthropic-format provider uses x-api-key auth',
    run: async () => {
        const bridge = await import('../dist/utils/modelSelectBridge.js');
        withEnv({ MODEL_ID: 'minimax-cn/MiniMax-M3', MINIMAX_CN_API_KEY: 'mmcn-key' }, () => {
            const cfg = bridge.loadLLMConfig();
            if (cfg.apiFormat !== 'anthropic') throw new Error('format=' + cfg.apiFormat);
            if (cfg.authHeader !== 'x-api-key') throw new Error('authHeader=' + cfg.authHeader);
            if (cfg.apiKey !== 'mmcn-key') throw new Error('key not resolved from MINIMAX_CN_API_KEY');
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
        });
    },
});

tests.push({
    name: 'hermes direct vendor strips only the provider segment',
    run: async () => {
        const bridge = await import('../dist/utils/modelSelectBridge.js');
        withEnv({ MODEL_ID: 'alibaba/qwen3.8-max', DASHSCOPE_API_KEY: 'ds-key' }, () => {
            const cfg = bridge.loadLLMConfig();
            if (cfg.provider !== 'alibaba') throw new Error('provider=' + cfg.provider);
            if (cfg.modelName !== 'qwen3.8-max') throw new Error('model=' + cfg.modelName);
            if (cfg.apiKey !== 'ds-key') throw new Error('key not resolved from DASHSCOPE_API_KEY');
            if (cfg.configError) throw new Error('unexpected config error: ' + cfg.configError);
        });
    },
});

tests.push({
    name: 'catalog-only hermes providers fail closed with a named error',
    run: async () => {
        const bridge = await import('../dist/utils/modelSelectBridge.js');
        for (const modelId of ['bedrock/some/model', 'vertex/some/model', 'moa/some/model']) {
            withEnv({ MODEL_ID: modelId }, () => {
                const cfg = bridge.loadLLMConfig();
                if (!cfg.configError || !/catalog-only/.test(cfg.configError)) {
                    throw new Error(modelId + ' must fail closed, got: ' + cfg.configError);
                }
            });
        }
    },
});

tests.push({
    name: 'a key for another provider is never sent to a hermes provider',
    run: async () => {
        const bridge = await import('../dist/utils/modelSelectBridge.js');
        withEnv({ MODEL_ID: 'opencode-go/glm-5', OPENCODE_GO_API_KEY: undefined, NOVITA_API_KEY: 'wrong-key' }, () => {
            const cfg = bridge.loadLLMConfig();
            if (cfg.apiKey === 'wrong-key') throw new Error('foreign key leaked');
            if (!cfg.configError || !/missing credential/.test(cfg.configError)) {
                throw new Error('expected missing-credential error, got: ' + cfg.configError);
            }
        });
    },
});

export default tests;
