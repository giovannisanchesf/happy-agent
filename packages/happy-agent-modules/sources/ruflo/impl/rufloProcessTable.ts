import { execFileHidden } from "../../utils/hiddenChildProcess.js";

/** How long one listing of the machine's processes is given. */
const LISTING_TIMEOUT_MS = 5_000;

/** One row of `ps`: enough to tell a process's identity, family, and group. */
export interface RufloProcessRow {
    readonly pid: number;
    readonly ppid: number;
    readonly pgid: number;
    /** `ps` start time with runs of spaces collapsed; with the PID it names one process. */
    readonly startedAt: string;
    readonly zombie: boolean;
    readonly command: string;
}

const ROW =
    /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s?(.*)$/;

/** Parse `ps -axo pid=,ppid=,pgid=,stat=,lstart=,command=` printed in the C locale. */
export function parseRufloProcessTable(listing: string): RufloProcessRow[] {
    const rows: RufloProcessRow[] = [];
    for (const line of listing.split("\n")) {
        const match = ROW.exec(line);
        if (match === null) continue;
        const [, pid, ppid, pgid, stat, startedAt, command] = match;
        rows.push({
            pid: Number(pid),
            ppid: Number(ppid),
            pgid: Number(pgid),
            startedAt: (startedAt ?? "").replace(/\s+/g, " "),
            zombie: (stat ?? "").startsWith("Z"),
            command: (command ?? "").trim(),
        });
    }
    return rows;
}

/**
 * Every process on the machine, read once. Throws when the listing fails: a caller deciding what
 * to stop must not mistake "could not look" for "nothing is running".
 */
export async function readRufloProcessTable(): Promise<RufloProcessRow[]> {
    const listing = await new Promise<string>((resolve, reject) => {
        execFileHidden(
            "/bin/ps",
            ["-axo", "pid=,ppid=,pgid=,stat=,lstart=,command="],
            {
                env: { ...process.env, LC_ALL: "C", LANG: "C" },
                maxBuffer: 32 * 1024 * 1024,
                timeout: LISTING_TIMEOUT_MS,
            },
            (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
        );
    });
    const rows = parseRufloProcessTable(listing);
    // A listing that does not even show the daemon was misread; trusting it would mean
    // concluding that nothing is running.
    if (!rows.some((row) => row.pid === process.pid)) {
        throw new Error("The process listing could not be read.");
    }
    return rows;
}
