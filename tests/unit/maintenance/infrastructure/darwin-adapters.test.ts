import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { HolderCheckUnavailableError } from "@session-manager/domain/errors/HolderCheckUnavailableError"
import { LsofHoldersAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/LsofHoldersAdapter"
import { PsProcessListAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/PsProcessListAdapter"
import type { ProcessEntry } from "@session-manager/domain/model/Database"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"

const onWindows = process.platform === "win32"

/**
 * F1 `macos-platform` unit specs (Step 3.1). Every process listing and holder check runs
 * through a stub executable written to a temp directory, which prints fixed `ps`/`lsof`
 * output and exits with a fixed code, so the suite runs on every platform. Synthetic
 * paths only; no live store is touched.
 */

/** A stand-in executable printing fixed stdout/stderr lines and exiting with the given code. */
function writeStub(directory: string, name: string, stdout: readonly string[], exit: number, stderr: readonly string[] = []): string {
  if (onWindows) {
    const path = join(directory, `${name}.cmd`)
    const lines = ["@echo off", ...stdout.map((line) => `echo ${line}`), ...stderr.map((line) => `echo ${line} 1>&2`), `exit /b ${exit}`]
    writeFileSync(path, `${lines.join("\r\n")}\r\n`)
    return path
  }
  const path = join(directory, name)
  const lines = [
    "#!/bin/sh",
    ...stdout.map((line) => `printf '%s\\n' '${line}'`),
    ...stderr.map((line) => `printf '%s\\n' '${line}' >&2`),
    `exit ${exit}`,
  ]
  writeFileSync(path, `${lines.join("\n")}\n`)
  chmodSync(path, 0o755)
  return path
}

/** A stand-in executable that also records the argv it was called with, one entry per line. */
function writeRecordingStub(
  directory: string,
  name: string,
  argvFile: string,
  stdout: readonly string[],
  exit: number,
  stderr: readonly string[] = [],
): string {
  if (onWindows) {
    const path = join(directory, `${name}.cmd`)
    const lines = [
      "@echo off",
      ":args",
      'if "%~1"=="" goto run',
      `echo %~1>> ${argvFile}`,
      "shift",
      "goto args",
      ":run",
      ...stdout.map((line) => `echo ${line}`),
      ...stderr.map((line) => `echo ${line} 1>&2`),
      `exit /b ${exit}`,
    ]
    writeFileSync(path, `${lines.join("\r\n")}\r\n`)
    return path
  }
  const path = join(directory, name)
  const lines = [
    "#!/bin/sh",
    `printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}`,
    ...stdout.map((line) => `printf '%s\\n' '${line}'`),
    ...stderr.map((line) => `printf '%s\\n' '${line}' >&2`),
    `exit ${exit}`,
  ]
  writeFileSync(path, `${lines.join("\n")}\n`)
  chmodSync(path, 0o755)
  return path
}

function readArgv(path: string): string[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
}

describe("PsProcessListAdapter", () => {
  const listings: { name: string; output: readonly string[]; image: string; expected: readonly ProcessEntry[] }[] = [
    {
      name: "[F1 UC-1.1] keeps the full-path comm whose basename is the image",
      output: ["      1 /sbin/launchd", "    101 /usr/local/bin/opencode", "    202 /usr/bin/other"],
      image: "opencode",
      expected: [{ image: "opencode", pid: 101 }],
    },
    {
      name: "[F1 UC-1.1] keeps a bare comm and a comm whose path holds spaces",
      output: ["    303 opencode", "     77 /Applications/My App/opencode"],
      image: "opencode",
      expected: [
        { image: "opencode", pid: 303 },
        { image: "opencode", pid: 77 },
      ],
    },
    {
      name: "[F1 UC-1.1] lists no process for an image that matches nothing",
      output: ["      1 /sbin/launchd", "    202 /usr/bin/other"],
      image: "no-such-image-opencode-db-compact",
      expected: [],
    },
    {
      name: "[F1 UC-1.1] ignores headers, blank lines and rows without a pid",
      output: ["PID COMM", "", "not-a-pid opencode", "    404 opencode"],
      image: "opencode",
      expected: [{ image: "opencode", pid: 404 }],
    },
  ]
  for (const listing of listings) {
    it(listing.name, () => {
      const directory = temporaryWorkspace("oc-db-ps-")
      try {
        const ps = new PsProcessListAdapter(writeStub(directory, "ps", listing.output, 0))
        assert.deepEqual(ps.list(listing.image), listing.expected)
      } finally {
        removeTemporary(directory)
      }
    })
  }

  it("[F1 UC-1.1] runs <ps> -axo pid=,comm= for the listing", () => {
    const directory = temporaryWorkspace("oc-db-ps-argv-")
    try {
      const argv = join(directory, "argv")
      const ps = new PsProcessListAdapter(writeRecordingStub(directory, "ps", argv, ["    9 opencode"], 0))
      assert.deepEqual(ps.list("opencode"), [{ image: "opencode", pid: 9 }])
      assert.deepEqual(readArgv(argv), ["-axo", "pid=,comm="])
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.1 negative] ps exiting non-zero raises a process-list error and writes nothing", () => {
    const directory = temporaryWorkspace("oc-db-ps-fail-")
    try {
      const ps = new PsProcessListAdapter(writeStub(directory, "ps", [], 1, ["ps: cannot examine processes"]))
      const before = readdirSync(directory).sort()
      assert.throws(() => ps.list("opencode"), /ps/)
      assert.deepEqual(readdirSync(directory).sort(), before)
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.1 negative] any other ps exit raises a process-list error", () => {
    const directory = temporaryWorkspace("oc-db-ps-fail-")
    try {
      const ps = new PsProcessListAdapter(writeStub(directory, "ps", [], 2))
      assert.throws(() => ps.list("opencode"), /ps \/.* failed \(exit 2\)/)
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.1 negative] a missing ps executable raises a process-list error", () => {
    const directory = temporaryWorkspace("oc-db-ps-fail-")
    try {
      const ps = new PsProcessListAdapter(join(directory, "no-such-ps"))
      assert.throws(() => ps.list("opencode"), /ps \/.*no-such-ps/)
    } finally {
      removeTemporary(directory)
    }
  })
})

describe("LsofHoldersAdapter", () => {
  const holdings: {
    name: string
    output: readonly string[]
    exit: number
    stderr?: readonly string[]
    expected: string | null
  }[] = [
    {
      name: '[F1 UC-1.2] names the single holder as "<comm> <pid>"',
      output: ["p100", "copencode"],
      exit: 0,
      expected: "opencode 100",
    },
    {
      name: "[F1 UC-1.2] sorts several holders by pid",
      output: ["p200", "csecond", "p100", "cfirst"],
      exit: 0,
      expected: "first 100, second 200",
    },
    {
      name: "[F1 UC-1.2] reports a process holding two targets once, ignoring file lines",
      output: ["p100", "copencode", "f12", "p100", "copencode", "f13"],
      exit: 0,
      expected: "opencode 100",
    },
    {
      name: "[F1 UC-1.2] ignores malformed lines and a comm without a process",
      output: ["garbage", "copencode", "p100", "c", "p200", "csecond"],
      exit: 0,
      expected: "second 200",
    },
    {
      name: "[F1 UC-1.2] parses holders from an exit-1 run that still names processes",
      output: ["p100", "copencode"],
      exit: 1,
      stderr: ["lsof: WARNING: cannot stat() file system"],
      expected: "opencode 100",
    },
    {
      name: "[F1 UC-1.2] lsof exit 1 with empty output means no holder",
      output: [],
      exit: 1,
      stderr: ["lsof: status error: No such file or directory"],
      expected: null,
    },
    {
      name: "[F1 UC-1.2] lsof exit 0 with empty output means no holder",
      output: [],
      exit: 0,
      expected: null,
    },
    {
      name: "[F1 UC-1.2] lsof exit 1 with unparseable output names nobody",
      output: ["garbage"],
      exit: 1,
      expected: null,
    },
  ]
  for (const holding of holdings) {
    it(holding.name, () => {
      const directory = temporaryWorkspace("oc-db-lsof-")
      try {
        const db = join(directory, "opencode.db")
        const holders = new LsofHoldersAdapter(writeStub(directory, "lsof", holding.output, holding.exit, holding.stderr ?? []))
        assert.equal(holders.heldBy(db), holding.expected)
      } finally {
        removeTemporary(directory)
      }
    })
  }

  it("[F1 UC-1.2] checks the database and the sidecars that exist", () => {
    const directory = temporaryWorkspace("oc-db-lsof-sidecar-")
    try {
      const db = join(directory, "opencode.db")
      writeFileSync(db, "db")
      writeFileSync(`${db}-wal`, "wal")
      // macOS temp folders are symlinks (/var -> /private/var): lsof sees the realpath.
      const real = join(realpathSync(directory), "opencode.db")
      const argv = join(directory, "argv")
      const holders = new LsofHoldersAdapter(writeRecordingStub(directory, "lsof", argv, ["p7", "copencode"], 0))
      assert.equal(holders.heldBy(db), "opencode 7")
      assert.deepEqual(readArgv(argv), ["-Fpc", "--", real, `${real}-wal`])
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.2] skips the sidecars that do not exist", () => {
    const directory = temporaryWorkspace("oc-db-lsof-sidecar-")
    try {
      const db = join(directory, "opencode.db")
      writeFileSync(db, "db")
      const real = join(realpathSync(directory), "opencode.db")
      const argv = join(directory, "argv")
      const holders = new LsofHoldersAdapter(writeRecordingStub(directory, "lsof", argv, [], 1))
      assert.equal(holders.heldBy(db), null)
      assert.deepEqual(readArgv(argv), ["-Fpc", "--", real])
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.2] watches the -wal, -shm and -journal sidecars of a held store", () => {
    const directory = temporaryWorkspace("oc-db-lsof-sidecar-")
    try {
      const db = join(directory, "opencode.db")
      writeFileSync(db, "db")
      writeFileSync(`${db}-wal`, "wal")
      writeFileSync(`${db}-shm`, "shm")
      writeFileSync(`${db}-journal`, "journal")
      const real = join(realpathSync(directory), "opencode.db")
      const argv = join(directory, "argv")
      const holders = new LsofHoldersAdapter(writeRecordingStub(directory, "lsof", argv, ["p7", "copencode"], 0))
      assert.equal(holders.heldBy(db), "opencode 7")
      assert.deepEqual(readArgv(argv), ["-Fpc", "--", real, `${real}-wal`, `${real}-shm`, `${real}-journal`])
    } finally {
      removeTemporary(directory)
    }
  })

  it.skipIf(onWindows)("[F1 UC-1.2] runs lsof against the realpath folder of the store", () => {
    const directory = temporaryWorkspace("oc-db-lsof-realpath-")
    try {
      const data = join(directory, "data")
      mkdirSync(data)
      const db = join(data, "opencode.db")
      writeFileSync(db, "db")
      const link = join(directory, "link")
      symlinkSync(data, link)
      const argv = join(directory, "argv")
      const holders = new LsofHoldersAdapter(writeRecordingStub(directory, "lsof", argv, ["p7", "copencode"], 0))
      assert.equal(holders.heldBy(join(link, "opencode.db")), "opencode 7")
      assert.deepEqual(readArgv(argv), ["-Fpc", "--", join(realpathSync(data), "opencode.db")])
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.2] uses the folder as given when it cannot be made canonical", () => {
    const directory = temporaryWorkspace("oc-db-lsof-realpath-")
    try {
      const db = join(directory, "missing", "opencode.db")
      const argv = join(directory, "argv")
      const holders = new LsofHoldersAdapter(writeRecordingStub(directory, "lsof", argv, [], 1))
      assert.equal(holders.heldBy(db), null)
      assert.deepEqual(readArgv(argv), ["-Fpc", "--", db])
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.2 negative] a missing lsof executable raises HolderCheckUnavailableError and writes nothing", () => {
    const directory = temporaryWorkspace("oc-db-lsof-fail-")
    try {
      const missing = join(directory, "no-such-lsof")
      const holders = new LsofHoldersAdapter(missing)
      const before = readdirSync(directory).sort()
      assert.throws(
        () => holders.heldBy(join(directory, "opencode.db")),
        (error: unknown) => error instanceof HolderCheckUnavailableError && (error as Error).message.includes("no-such-lsof"),
      )
      assert.deepEqual(readdirSync(directory).sort(), before)
    } finally {
      removeTemporary(directory)
    }
  })

  it("[F1 UC-1.2 negative] any other lsof exit raises HolderCheckUnavailableError", () => {
    const directory = temporaryWorkspace("oc-db-lsof-fail-")
    try {
      const holders = new LsofHoldersAdapter(writeStub(directory, "lsof", ["p100", "copencode"], 2, ["lsof: fatal"]))
      const before = readdirSync(directory).sort()
      assert.throws(() => holders.heldBy(join(directory, "opencode.db")), HolderCheckUnavailableError)
      assert.deepEqual(readdirSync(directory).sort(), before)
    } finally {
      removeTemporary(directory)
    }
  })
})

describe("HolderCheckUnavailableError", () => {
  it("[F1 UC-1.2] names the executable and the exit", () => {
    const error = new HolderCheckUnavailableError("/usr/sbin/lsof", "exit 2")
    assert.ok(error instanceof Error)
    assert.equal(error.name, "HolderCheckUnavailableError")
    assert.match(error.message, /\/usr\/sbin\/lsof/)
    assert.match(error.message, /exit 2/)
  })
})
