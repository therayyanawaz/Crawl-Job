/** Shared release history for deploy.sh and rollback.sh. No service or Git calls. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const isCommit = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

function readMarker(path) {
    let text;
    try {
        text = readFileSync(path, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    let marker;
    try {
        marker = JSON.parse(text);
    } catch {
        throw new Error('Invalid rollback marker: expected JSON.');
    }
    if (!isCommit(marker?.commit) || (marker.previousCommit != null && marker.previousCommit !== '' && !isCommit(marker.previousCommit))) {
        throw new Error('Invalid rollback marker: expected commit IDs.');
    }
    return marker;
}

function record(path, current, previous, nodeVersion, user) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify({
            commit: current,
            previousCommit: previous && previous !== current ? previous : '',
            verifiedAt: new Date().toISOString(),
            nodeVersion,
            deployedBy: user,
        }, null, 2) + '\n', { flag: 'wx' });
        renameSync(tmp, path);
    } finally {
        rmSync(tmp, { force: true });
    }
}

try {
    const [action, path, current, nodeVersion, user] = process.argv.slice(2);
    if (!path || !isCommit(current)) throw new Error('Release marker needs a path and a full commit ID.');
    const existing = readMarker(path);
    if (action === 'plan') {
        if (!existing) throw new Error('No rollback marker. Pass an explicit commit or tag.');
        if (existing.commit !== current) {
            console.log(existing.commit);
        } else if (existing.previousCommit && existing.previousCommit !== current) {
            console.log(existing.previousCommit);
        } else {
            throw new Error('No previous verified release. Pass an explicit commit or tag.');
        }
    } else if (action === 'deploy') {
        // Deploying the same commit again must not erase its verified predecessor.
        const previous = existing?.commit === current ? existing.previousCommit : existing?.commit;
        record(path, current, previous, nodeVersion, user);
    } else if (action === 'rollback') {
        // Keep known history when returning from an unverified HEAD to that
        // same good release. Never promote the release we just abandoned.
        const previous = existing?.commit === current ? existing.previousCommit : '';
        record(path, current, previous, nodeVersion, user);
    } else if (action !== 'validate') {
        throw new Error('Unknown release-marker action.');
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 2;
}
