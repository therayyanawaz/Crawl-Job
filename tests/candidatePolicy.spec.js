/**
 * tests/candidatePolicy.spec.js
 *
 * W21: the candidate policy comes from validated configuration. The example
 * profile is never used as a fallback, invalid values are dropped with a
 * warning, and an unknown salary is not a verdict.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tests = [];

function profileFile(content) {
    const dir = mkdtempSync(join(tmpdir(), "profile-"));
    const path = join(dir, "profile.yml");
    writeFileSync(path, content, "utf-8");
    return path;
}

const VALID_PROFILE = `
candidate:
  name: "Test"
  available_from: "2027-01-15"
  graduation: "2027-02-30"
target_roles:
  - "Software Engineer"
  - "  Backend Developer  "
compensation:
  target_range:
    min: 600000
    max: 2000000
  currency: inr
`;

tests.push({
    name: "a missing profile means no policy, not the example's numbers",
    run: async () => {
        const { loadCandidatePolicy } = await import("../dist/utils/candidatePolicy.js");
        const policy = loadCandidatePolicy(join(tmpdir(), "does-not-exist", "profile.yml"));

        if (policy.source !== "none") throw new Error(`source: ${policy.source}`);
        if (policy.salaryTarget !== null) throw new Error("a salary target was invented");
        if (policy.warnings.length === 0) throw new Error("the missing profile was not reported");
    }
});

tests.push({
    name: "a valid profile provides the salary target and trims roles",
    run: async () => {
        const { loadCandidatePolicy } = await import("../dist/utils/candidatePolicy.js");
        const policy = loadCandidatePolicy(profileFile(VALID_PROFILE));

        if (policy.source !== "profile") throw new Error(`source: ${policy.source}`);
        if (policy.salaryTarget?.min !== 600000) throw new Error("min lost");
        if (policy.salaryTarget?.max !== 2000000) throw new Error("max lost");
        if (policy.salaryTarget?.currency !== "INR") throw new Error("currency not normalised");
        if (policy.roles.join("|") !== "Software Engineer|Backend Developer") throw new Error(policy.roles.join("|"));
        if (policy.availableFrom !== "2027-01-15") throw new Error("valid date lost");
        if (policy.graduation !== null) throw new Error("an impossible calendar date was accepted");
        if (!policy.warnings.some((warning) => warning.includes("graduation"))) {
            throw new Error("the invalid graduation date was not reported");
        }
    }
});

tests.push({
    name: "invalid compensation values are dropped with a warning instead of being guessed",
    run: async () => {
        const { buildCandidatePolicy } = await import("../dist/utils/candidatePolicy.js");

        const inverted = buildCandidatePolicy({
            compensation: { target_range: { min: 900000, max: 500000 }, currency: "INR" }
        });
        if (inverted.salaryTarget !== null) throw new Error("an inverted range was accepted");

        const badCurrency = buildCandidatePolicy({
            compensation: { target_range: { min: 300000, max: 500000 }, currency: "rupees" }
        });
        if (badCurrency.salaryTarget !== null) throw new Error("an invalid currency was accepted");

        const negative = buildCandidatePolicy({
            compensation: { target_range: { min: -1, max: 500000 }, currency: "INR" }
        });
        if (negative.salaryTarget !== null) throw new Error("a negative minimum was accepted");

        for (const policy of [inverted, badCurrency, negative]) {
            if (policy.warnings.length === 0) throw new Error("no warning was reported");
        }
    }
});

tests.push({
    name: "a salary below the target is rejected, but an unknown salary or another currency is not",
    run: async () => {
        const { buildCandidatePolicy, salaryTargetVerdict } = await import("../dist/utils/candidatePolicy.js");
        const policy = buildCandidatePolicy({
            compensation: { target_range: { min: 600000, max: 2000000 }, currency: "INR" }
        });

        const low = salaryTargetVerdict(
            {
                title: "Engineer",
                url: "https://x.test/1",
                source: "test",
                compensation: { annualMin: 300000, annualMax: 400000, currency: "INR", period: "year", evidence: null }
            },
            policy
        );
        if (low.passed) throw new Error("a confident salary below the target passed");

        const unknown = salaryTargetVerdict({ title: "Engineer", url: "https://x.test/2", source: "test" }, policy);
        if (!unknown.passed) throw new Error("an unknown salary was rejected");

        const otherCurrency = salaryTargetVerdict(
            {
                title: "Engineer",
                url: "https://x.test/3",
                source: "test",
                compensation: { annualMin: 30000, annualMax: 40000, currency: "USD", period: "year", evidence: null }
            },
            policy
        );
        if (!otherCurrency.passed) throw new Error("a USD salary was compared with an INR target");
    }
});

tests.push({
    name: "role priorities are a soft signal with an explicit unknown state",
    run: async () => {
        const { buildCandidatePolicy, roleRelevance } = await import("../dist/utils/candidatePolicy.js");

        const withRoles = buildCandidatePolicy({ target_roles: ["Backend Developer"] });
        if (roleRelevance({ title: "Backend Developer", url: "https://x.test/1", source: "test" }, withRoles) !== "priority") {
            throw new Error("a priority role was not recognised");
        }
        if (
            roleRelevance({ title: "International Sales Consultant", url: "https://x.test/2", source: "test" }, withRoles) !==
            "not_priority"
        ) {
            throw new Error("an unrelated role was marked priority");
        }

        const noRoles = buildCandidatePolicy({});
        if (roleRelevance({ title: "Backend Developer", url: "https://x.test/3", source: "test" }, noRoles) !== "unknown") {
            throw new Error("an empty role list was treated as a verdict");
        }
    }
});

export default tests;
