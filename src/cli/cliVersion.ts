/**
 * Parses `kiro-cli --version` and chooses `kiro-cli acp` spawn arguments.
 */

const MAX_PLAUSIBLE_CLI_MAJOR = 10;

/**
 * Reads the major version from CLI stdout. Returns null when output does not
 * look like a Kiro CLI release (for example `node --version` in unit tests).
 */
export function parseKiroCliMajor(versionOutput: string): number | null {
    const trimmed = versionOutput.trim();
    const match = trimmed.match(/(?:kiro-cli\s+)?v?(\d+)\.(\d+)(?:\.(\d+))?/i);
    if (!match) {
        return null;
    }
    const major = Number.parseInt(match[1], 10);
    if (Number.isNaN(major) || major > MAX_PLAUSIBLE_CLI_MAJOR) {
        return null;
    }
    return major;
}

/** Arguments for `spawn(cliPath, args)` when starting the ACP server. */
export function acpSpawnArgs(cliMajor: number | null): string[] {
    const args = ['acp'];
    if (cliMajor !== null && cliMajor >= 3) {
        args.push('--agent-engine=v3');
    }
    return args;
}

/**
 * Normalizes spawn argv for `kiro-cli`. Accepts either the full argv from
 * `acpSpawnArgs` or extra flags after `acp`. Never emits a second `acp`
 * token: CLI 3.14 exits with code 2 on `kiro-cli acp acp`.
 */
export function resolveAcpSpawnArgs(acpArgs?: string[]): string[] {
    if (!acpArgs || acpArgs.length === 0) {
        return ['acp'];
    }
    if (acpArgs[0] === 'acp') {
        return [...acpArgs];
    }
    return ['acp', ...acpArgs];
}