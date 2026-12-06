/**
 * A memory limit the kernel enforces, where it can (TDM-101).
 *
 * On Linux with cgroup v2, `cgroupMemoryLimit` makes a child cgroup of the one
 * this gateway runs in, `tandem-<launch name>`, sets its `memory.max` to the
 * worker's memory limit and moves the worker's pid into it. What the worker
 * starts after that is in the same cgroup, and the kernel ends the tree at the
 * limit (an OOM kill) instead of up to one sample later. `oomKilled` reads
 * `memory.events` once the worker has ended, so its usage line can say
 * `over_memory` for that kill too.
 *
 * It is best effort and quiet: not Linux, no cgroup v2, a cgroup that is not
 * writable by this user, or no memory controller delegated to it, and it
 * answers undefined. The sampler (usage.ts) is then the only enforcement, as
 * it always is on macOS. A process the worker started before its pid was
 * moved stays where it was; the sampler still counts and stops it.
 */
import fs from "node:fs";
import path from "node:path";

export type CgroupLimit = {
  /** The cgroup's folder. */
  dir: string;
  /** Whether the kernel ended a process in it at `memory.max`. */
  oomKilled(): boolean;
  /** Remove the cgroup. It stays while a process is still in it. Never throws. */
  remove(): void;
};

export type CgroupOptions = {
  /** Where cgroup v2 is mounted. Default /sys/fs/cgroup. */
  root?: string;
  /** This process's `/proc/self/cgroup` text. Default read from there. */
  self?: string;
  /** The platform. Default process.platform. */
  platform?: NodeJS.Platform;
};

const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Put `pid` in a new cgroup with `memory.max` at `memoryMb`, or undefined when that cannot be done here. Never throws. */
export function cgroupMemoryLimit(name: string, pid: number, memoryMb: number, options: CgroupOptions = {}): CgroupLimit | undefined {
  if ((options.platform ?? process.platform) !== "linux") return undefined;
  if (!SAFE_NAME.test(name) || !Number.isInteger(pid) || pid <= 1 || !(memoryMb > 0)) return undefined;
  const root = options.root ?? "/sys/fs/cgroup";
  let dir: string | undefined;
  try {
    const text = options.self ?? fs.readFileSync("/proc/self/cgroup", "utf8");
    // cgroup v2 is the one line `0::<path>`.
    const own = text.split("\n").find((line) => line.startsWith("0::"));
    if (!own) return undefined;
    const ownDir = path.join(root, own.slice(3).trim());
    if (!ownDir.startsWith(path.resolve(root))) return undefined;
    dir = path.join(ownDir, `tandem-${name}`);
    fs.mkdirSync(dir);
    const max = path.join(dir, "memory.max");
    // No memory.max: the memory controller is not delegated to this subtree.
    if (!fs.existsSync(max)) throw new Error("no memory controller");
    fs.writeFileSync(max, String(Math.floor(memoryMb * 1024 * 1024)));
    fs.writeFileSync(path.join(dir, "cgroup.procs"), String(pid));
  } catch {
    if (dir) removeDir(dir);
    return undefined;
  }
  const made = dir;
  return {
    dir: made,
    oomKilled: () => {
      try {
        const m = /^oom_kill (\d+)$/m.exec(fs.readFileSync(path.join(made, "memory.events"), "utf8"));
        return !!m && Number(m[1]) > 0;
      } catch {
        return false;
      }
    },
    remove: () => removeDir(made),
  };
}

function removeDir(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // a process is still in it, or it is gone already
  }
}
