/**
 * W06 — one filter location, one interpretation.
 */

import { readFileSync } from 'node:fs';

const titleFilter = { positive: ['engineer'], negative: ['manager'] };

const tests = [];

tests.push({
    name: 'legacy top-level filters are folded into filters',
    run: async () => {
        const { normalizePortalConfig } = await import('../dist/utils/portalConfig.js');
        const { config, warnings } = normalizePortalConfig({ title_filter: titleFilter });
        if (JSON.stringify(config.filters.title_filter) !== JSON.stringify(titleFilter)) throw new Error('legacy filter not folded in');
        if (config.title_filter !== undefined) throw new Error('legacy key survived normalization');
        if (warnings.length !== 0) throw new Error('clean migration warned: ' + warnings.join('; '));
    },
});

tests.push({
    name: 'nested filters win and the conflict is reported',
    run: async () => {
        const { normalizePortalConfig } = await import('../dist/utils/portalConfig.js');
        const nested = { positive: ['developer'], negative: [] };
        const { config, warnings } = normalizePortalConfig({ filters: { title_filter: nested }, title_filter: titleFilter });
        if (config.filters.title_filter.positive[0] !== 'developer') throw new Error('nested filter did not win');
        if (!warnings.some((w) => w.includes('title_filter'))) throw new Error('conflict not reported');
    },
});

tests.push({
    name: 'loader defaults never leave filters undefined',
    run: async () => {
        const { normalizePortalConfig } = await import('../dist/utils/portalConfig.js');
        const { config } = normalizePortalConfig({});
        if (!config.filters || !config.filters.title_filter) throw new Error('filters missing after normalization');
        if (!Array.isArray(config.tracked_companies)) throw new Error('tracked_companies missing');
    },
});

tests.push({
    name: 'company prefilter returns every configured company (no silent no-op)',
    run: async () => {
        const mod = await import('../dist/utils/portalConfig.js');
        const before = mod.loadPortalConfig();
        const companies = mod.getFilteredCompanies();
        if (companies.length !== before.tracked_companies.length) throw new Error('prefilter dropped companies');
    },
});

tests.push({
    name: 'the example config validates and normalizes to the canonical shape',
    run: async () => {
        const yaml = await import('js-yaml');
        const { normalizePortalConfig } = await import('../dist/utils/portalConfig.js');
        const { validatePortalsConfig } = await import('../dist/utils/portalValidator.js');
        const raw = yaml.load(readFileSync('config/portals.example.yml', 'utf8'));
        const { config, warnings } = normalizePortalConfig(raw);
        if (warnings.length !== 0) throw new Error('example config conflicts: ' + warnings.join('; '));
        const result = await validatePortalsConfig(config);
        if (result.errors.length !== 0) throw new Error('example config invalid: ' + JSON.stringify(result.errors));
    },
});

tests.push({
    name: 'validator reads the same location the loader writes',
    run: async () => {
        const { validatePortalsConfig } = await import('../dist/utils/portalValidator.js');
        const nested = await validatePortalsConfig({ filters: { title_filter: { positive: [''], negative: [] } } });
        if (nested.errors.length === 0) throw new Error('empty keyword inside filters was accepted');
        const legacy = await validatePortalsConfig({ title_filter: { positive: [''], negative: [] } });
        if (legacy.errors.length === 0) throw new Error('empty keyword in legacy location was accepted');
    },
});

export default tests;
