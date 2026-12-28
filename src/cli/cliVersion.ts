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