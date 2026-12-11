const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const githubSource = fs.readFileSync(
  path.join(__dirname, "..", "GitHub.js"),
  "utf8",
);
const dataGeneratorSource = fs.readFileSync(
  path.join(__dirname, "..", "DataGenerator.js"),
  "utf8",
);
const workerSource = fs.readFileSync(
  path.join(__dirname, "..", "CatalogPublicationService.js"),
  "utf8",
);

const rate = { eurToUah: 44, source: "test", updated: "2026-12-11" };

function product(sku, images = []) {
  return {
    id: "P-" + sku,
    sku,
    category: "Furniture",
    brand: "PREVIA",
    name: "Product " + sku,
    currency: "EUR",
    price: 10,
    sale: false,
    salePercent: 0,
    oldPrice: 0,
    status: "available",
    dateAdded: "2026-12-01",
    eraFrom: "",
    eraTo: "",
    description: "Description",
    images,
  };
}

function generatedDataJS(products) {
  return "const exchangeRate = " + JSON.stringify(rate, null, 2) + ";\n\n" +
    "const products = " + JSON.stringify(products, null, 2) + ";";
}

function bytes(value) {
  if (Array.isArray(value)) {
    return Buffer.from(value.map((byte) => byte < 0 ? byte + 256 : byte));
  }
  return Buffer.from(String(value), "utf8");
}

function createHarness(options = {}) {
  const calls = [];
  const logs = [];
  const blobContents = Object.assign({}, options.blobs || {});
  const treeContents = Object.assign({}, options.trees || {});
  const commits = Object.assign({}, options.commits || {});
  let pending = options.pending !== false;
  let sequence = 0;

  const manifestContent = typeof options.manifest === "undefined"
    ? JSON.stringify({ W0001: [{ name: "1.jpg" }] })
    : options.manifest;
  const initialTree = [];
  if (manifestContent !== null) {
    if (!options.manifestBlobMissing) {
      blobContents.manifestBlob = manifestContent;
    }
    initialTree.push({
      path: "media-manifest.json",
      type: "blob",
      sha: "manifestBlob",
    });
  }
  if (typeof options.dataJS !== "undefined" && options.dataJS !== null) {
    blobContents.dataBlob = options.dataJS;
    initialTree.push({ path: "data.js", type: "blob", sha: "dataBlob" });
  }
  treeContents.initialTree = {
    tree: initialTree,
    truncated: options.treeTruncated === true,
  };
  commits.initialCommit = "initialTree";
  let branchCommit = "initialCommit";
  let treeReadCount = 0;

  function setDescendantCommit(targetCommit) {
    branchCommit = "descendantCommit";
    let descendantTree = commits[targetCommit];
    if (options.patchAppliedDescendantReplacesData) {
      const targetTree = treeContents[descendantTree];
      descendantTree = "descendantTree";
      blobContents.laterDataBlob = "const products = []";
      treeContents[descendantTree] = {
        tree: targetTree.tree.map((entry) => entry.path === "data.js"
          ? Object.assign({}, entry, { sha: "laterDataBlob" })
          : entry),
        truncated: false,
      };
    }
    commits.descendantCommit = descendantTree;
    options.descendantConfirmation = true;
  }

  const sandbox = {
    console,
    getConfig: () => ({
      github_owner: "owner",
      github_repo: "repo",
      github_branch: "main",
      github_token: "token",
    }),
    Logger: {
      log(value) { logs.push(String(value)); },
    },
    Utilities: {
      newBlob(value) {
        const data = bytes(value);
        return {
          getBytes: () => Array.from(data).map((byte) => byte > 127 ? byte - 256 : byte),
          getDataAsString: () => data.toString("utf8"),
        };
      },
      base64Encode(value) { return bytes(value).toString("base64"); },
      base64Decode(value) {
        return Array.from(Buffer.from(String(value).replace(/\s/g, ""), "base64"))
          .map((byte) => byte > 127 ? byte - 256 : byte);
      },
      formatDate(value) { return String(value); },
    },
    Session: { getScriptTimeZone: () => "UTC" },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty() { return pending ? "1" : null; },
          deleteProperty() {
            if (options.clearFailsAfterDelete) {
              pending = false;
              throw new Error("pending delete response was lost");
            }
            if (options.clearFails) throw new Error("pending delete failed");
            pending = false;
          },
          setProperty(_key, value) {
            if (options.restoreFails) throw new Error("pending restore failed");
            pending = value === "1";
          },
        };
      },
    },
    LockService: {
      getScriptLock() {
        return {
          waitLock() { calls.push("lock:acquire"); },
          releaseLock() { calls.push("lock:release"); },
        };
      },
    },
    getProducts() {
      calls.push("products:read");
      return options.products || [product("W0001")];
    },
    getExchangeRate: () => rate,
    UrlFetchApp: {
      fetch(url, request) {
        const method = String(request.method || "get").toUpperCase();
        const pathName = url.replace("https://api.github.com/repos/owner/repo", "");
        const call = { method, path: pathName, url, request };
        calls.push(call);

        if (options.failAt === calls.filter((entry) => typeof entry === "object").length) {
          return response(401, { message: "unauthorized" });
        }

        if (method === "GET" && pathName === "/branches/main") {
          const branchReadCount = calls.filter((entry) =>
            typeof entry === "object" && entry.path === "/branches/main"
          ).length;
          if (options.changeManifestBeforeUnchangedCheck && branchReadCount === 3) {
            const nextTree = initialTree.filter((entry) => entry.path !== "media-manifest.json");
            blobContents.changedManifestBlob = JSON.stringify({ W0001: [{ name: "2.jpg" }] });
            nextTree.push({
              path: "media-manifest.json",
              type: "blob",
              sha: "changedManifestBlob",
            });
            treeContents.changedManifestTree = { tree: nextTree, truncated: false };
            commits.changedManifestCommit = "changedManifestTree";
            branchCommit = "changedManifestCommit";
          }
          if (options.manifestAppearsBeforeUnchangedCheck && branchReadCount === 3) {
            const nextTree = initialTree.filter((entry) => entry.path !== "media-manifest.json");
            blobContents.appearedManifestBlob = JSON.stringify({ W0001: [] });
            nextTree.push({
              path: "media-manifest.json",
              type: "blob",
              sha: "appearedManifestBlob",
            });
            treeContents.appearedManifestTree = { tree: nextTree, truncated: false };
            commits.appearedManifestCommit = "appearedManifestTree";
            branchCommit = "appearedManifestCommit";
          }
          if (options.moveBeforeRefCheck && branchReadCount === 3) {
            branchCommit = "otherCommit";
            commits.otherCommit = "otherTree";
            const competingTree = initialTree.filter((entry) => entry.path !== "data.js");
            if (options.independentSameBlob) {
              competingTree.push({ path: "data.js", type: "blob", sha: "newBlob1" });
            }
            treeContents.otherTree = {
              tree: competingTree,
              truncated: false,
            };
          }
          return response(200, {
            name: "main",
            commit: {
              sha: branchCommit,
              commit: { tree: { sha: commits[branchCommit] } },
            },
          });
        }

        if (method === "GET" && pathName.startsWith("/git/trees/")) {
          const treeSha = pathName.match(/\/git\/trees\/([^?]+)/)[1];
          treeReadCount += 1;
          if (options.headChangesDuringTreeRead === treeReadCount) {
            const currentTree = treeContents[commits[branchCommit]] || { tree: [] };
            branchCommit = "snapshotRaceCommit";
            commits.snapshotRaceCommit = "snapshotRaceTree";
            treeContents.snapshotRaceTree = {
              tree: currentTree.tree,
              truncated: false,
            };
          }
          return response(200, treeContents[treeSha] || { tree: [], truncated: false });
        }

        if (method === "GET" && pathName.startsWith("/git/blobs/")) {
          const blobSha = pathName.split("/").pop();
          if (!(blobSha in blobContents)) return response(404, {});
          return response(200, {
            encoding: "base64",
            content: bytes(blobContents[blobSha]).toString("base64"),
          });
        }

        if (method === "GET" && pathName.startsWith("/compare/")) {
          const [baseSha, headSha] = pathName.slice("/compare/".length).split("...");
          const isDescendant = options.descendantConfirmation === true;
          return response(200, {
            status: isDescendant ? "ahead" : "diverged",
            ahead_by: isDescendant ? 1 : 0,
            merge_base_commit: {
              sha: isDescendant ? baseSha : "initialCommit",
            },
            base_commit: { sha: baseSha },
            head_commit: { sha: headSha },
          });
        }

        if (method === "POST" && pathName === "/git/blobs") {
          const payload = JSON.parse(request.payload);
          const sha = "newBlob" + (++sequence);
          blobContents[sha] = Buffer.from(payload.content, "base64").toString("utf8");
          return response(201, { sha });
        }

        if (method === "POST" && pathName === "/git/trees") {
          const payload = JSON.parse(request.payload);
          const sha = "newTree" + (++sequence);
          const base = treeContents[payload.base_tree] || { tree: [] };
          const entries = base.tree.filter((entry) =>
            !payload.tree.some((change) => change.path === entry.path)
          ).concat(payload.tree);
          treeContents[sha] = { tree: entries, truncated: false };
          return response(201, { sha });
        }

        if (method === "POST" && pathName === "/git/commits") {
          const payload = JSON.parse(request.payload);
          const sha = "newCommit" + (++sequence);
          commits[sha] = payload.tree;
          return response(201, { sha });
        }

        if (method === "PATCH" && pathName === "/git/refs/heads/main") {
          if (options.patchThrows) {
            if (options.patchAppliedDescendant) {
              const targetCommit = JSON.parse(request.payload).sha;
              setDescendantCommit(targetCommit);
            } else if (options.patchApplied) {
              branchCommit = JSON.parse(request.payload).sha;
            }
            throw new Error("network timed out");
          }
          const payload = JSON.parse(request.payload);
          if (options.patchAppliedDescendant) {
            setDescendantCommit(payload.sha);
          } else {
            branchCommit = payload.sha;
          }
          return response(200, { object: { sha: branchCommit } });
        }

        return response(404, {});
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(githubSource, sandbox, { filename: "GitHub.js" });
  vm.runInContext(dataGeneratorSource, sandbox, { filename: "DataGenerator.js" });
  vm.runInContext(workerSource, sandbox, { filename: "CatalogPublicationService.js" });

  return {
    sandbox,
    calls,
    logs,
    pending: () => pending,
    blobContents,
    treeContents,
    commits,
  };
}

function response(code, body) {
  return {
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(body),
    getAllHeaders: () => ({}),
  };
}

test("skips without pending work and makes no GitHub requests", () => {
  const harness = createHarness({ pending: false });

  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.sandbox.processPendingCatalogPublication())),
    { success: true, skipped: true },
  );
  assert.equal(harness.calls.filter((entry) => typeof entry === "object").length, 0);
  assert.equal(harness.calls.includes("products:read"), false);
});

test("publishes with Git Data API from the manifest without Drive inventory", () => {
  const dataJS = generatedDataJS([product("W0001", ["images/W0001/1.jpg"])]);
  const harness = createHarness({
    manifest: JSON.stringify({ W0001: [{ name: "1.jpg" }] }),
    products: [product("W0001")],
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();
  const calls = harness.calls.filter((entry) => typeof entry === "object");

  assert.equal(result.success, true);
  assert.equal(harness.pending(), false);
  assert.equal(calls.some((call) => call.path.includes("/contents/")), false);
  assert.equal(calls.some((call) => call.path === "/git/blobs" && call.method === "POST"), true);
  assert.equal(calls.some((call) => call.path === "/git/trees" && call.method === "POST"), true);
  assert.equal(calls.some((call) => call.path === "/git/commits" && call.method === "POST"), true);
  assert.equal(calls.some((call) => call.path === "/git/refs/heads/main" && call.method === "PATCH"), true);
  assert.equal(
    harness.blobContents.newBlob1,
    dataJS,
  );
  const refUpdate = calls.find((call) =>
    call.path === "/git/refs/heads/main" && call.method === "PATCH"
  );
  assert.equal(refUpdate.request.payload.includes('"force":false'), true);
});

test("accepts an explicitly empty media array", () => {
  const harness = createHarness({
    manifest: JSON.stringify({ W0001: [] }),
    products: [product("W0001")],
    dataJS: generatedDataJS([product("W0001", ["images/W0001/old.jpg"])]),
  });

  assert.equal(harness.sandbox.processPendingCatalogPublication().success, true);
  assert.equal(harness.pending(), false);
});

test("clears pending without a commit when the generated data.js is already current", () => {
  const currentData = generatedDataJS([
    product("W0001", ["images/W0001/1.jpg"]),
  ]);
  const harness = createHarness({ dataJS: currentData });

  const result = harness.sandbox.processPendingCatalogPublication();
  const calls = harness.calls.filter((entry) => typeof entry === "object");

  assert.equal(result.success, true);
  assert.equal(result.unchanged, true);
  assert.equal(harness.pending(), false);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  assert.equal(calls.some((call) => call.method === "PATCH"), false);
});

test("rejects an unchanged snapshot when HEAD moves between the branch read and tree read", () => {
  const currentData = generatedDataJS([product("W0001", [])]);
  const harness = createHarness({
    dataJS: currentData,
    headChangesDuringTreeRead: 2,
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(result.unchanged, undefined);
  assert.equal(harness.pending(), true);
});

test("keeps pending when the manifest changes but data.js is unchanged during no-op confirmation", () => {
  const currentData = generatedDataJS([product("W0001", [])]);
  const harness = createHarness({
    manifest: JSON.stringify({ W0001: [] }),
    dataJS: currentData,
    changeManifestBeforeUnchangedCheck: true,
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(result.unchanged, undefined);
  assert.equal(harness.pending(), true);
});

test("keeps pending when a manifest appears during no-op confirmation", () => {
  const currentData = generatedDataJS([product("W0001", [])]);
  const harness = createHarness({
    manifest: null,
    dataJS: currentData,
    manifestAppearsBeforeUnchangedCheck: true,
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(result.unchanged, undefined);
  assert.equal(harness.pending(), true);
});

test("rejects a missing manifest only when it would erase previously published photos", () => {
  const previous = generatedDataJS([product("W0001", ["images/W0001/old.jpg"])]);
  const lostPhotos = createHarness({ manifest: null, dataJS: previous });
  const noPriorPhotos = createHarness({
    manifest: null,
    dataJS: generatedDataJS([product("W0001", [])]),
  });
  const firstPublish = createHarness({ manifest: null });

  assert.equal(lostPhotos.sandbox.processPendingCatalogPublication().success, false);
  assert.equal(lostPhotos.pending(), true);
  assert.equal(noPriorPhotos.sandbox.processPendingCatalogPublication().success, true);
  assert.equal(firstPublish.sandbox.processPendingCatalogPublication().success, true);
});

test("rejects empty or malformed manifests and unsafe image entries", () => {
  const invalidManifests = [
    "",
    "not-json",
    "null",
    "[]",
    JSON.stringify({ W0001: {} }),
    JSON.stringify({ W0001: [null] }),
    JSON.stringify({ W0001: [{}] }),
    JSON.stringify({ W0001: [{ name: "../1.jpg" }] }),
    JSON.stringify({ W0001: [{ name: "folder/1.jpg" }] }),
    JSON.stringify({ W0001: [{ name: "folder\\1.jpg" }] }),
    JSON.stringify({ W0001: [{ name: ".." }] }),
    JSON.stringify({ W0001: [{ name: "no-extension" }] }),
    JSON.stringify({ W0001: [{ name: "1.gif" }] }),
  ];

  for (const manifest of invalidManifests) {
    const harness = createHarness({
      manifest,
      dataJS: generatedDataJS([product("W0001", [])]),
    });
    const result = harness.sandbox.processPendingCatalogPublication();
    assert.equal(result.success, false, "manifest should be rejected: " + manifest);
    assert.equal(harness.pending(), true);
  }
});

test("rejects a manifest blob 404 and a truncated Git tree without clearing pending", () => {
  const missingBlob = createHarness({ manifestBlobMissing: true });
  const truncatedTree = createHarness({ treeTruncated: true });

  assert.equal(missingBlob.sandbox.processPendingCatalogPublication().success, false);
  assert.equal(missingBlob.pending(), true);
  assert.equal(truncatedTree.sandbox.processPendingCatalogPublication().success, false);
  assert.equal(truncatedTree.pending(), true);
});

test("rejects unexpected current data.js format without executing it", () => {
  const harness = createHarness({
    dataJS: "throw new Error('must not execute');",
  });

  assert.equal(harness.sandbox.processPendingCatalogPublication().success, false);
  assert.equal(harness.pending(), true);
});

test("a branch change before ref update leaves pending and does not patch the ref", () => {
  const harness = createHarness({
    moveBeforeRefCheck: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();
  const calls = harness.calls.filter((entry) => typeof entry === "object");

  assert.equal(result.success, false);
  assert.equal(harness.pending(), true);
  assert.equal(calls.some((call) => call.method === "PATCH"), false);
});

test("reconciles an ambiguous ref response when the intended blob reached the branch", () => {
  const harness = createHarness({
    patchThrows: true,
    patchApplied: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, true);
  assert.equal(harness.pending(), false);
  assert.equal(result.unchanged, false);
});

test("rejects publication confirmation when HEAD moves between the verification ref and tree reads", () => {
  const harness = createHarness({
    patchThrows: true,
    patchApplied: true,
    headChangesDuringTreeRead: 2,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(harness.pending(), true);
  assert.equal(
    harness.calls.some((call) => typeof call === "object" &&
      call.path === "/git/refs/heads/main" && call.method === "PATCH"),
    true,
  );
});

test("reconciles a lost ref response when a later branch commit descends from the worker commit", () => {
  const harness = createHarness({
    patchThrows: true,
    patchAppliedDescendant: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, true);
  assert.equal(result.published, undefined);
  assert.equal(result.unchanged, false);
  assert.equal(harness.pending(), false);
  assert.equal(
    harness.calls.some((call) => typeof call === "object" && call.path.startsWith("/compare/")),
    true,
  );
});

test("does not confirm publication when a descendant replaced the worker data.js blob", () => {
  const harness = createHarness({
    patchThrows: true,
    patchAppliedDescendant: true,
    patchAppliedDescendantReplacesData: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(harness.pending(), true);
  assert.equal(
    harness.calls.some((call) => typeof call === "object" && call.path.startsWith("/compare/")),
    true,
  );
});

test("does not treat an independent commit with identical data.js as the worker publication", () => {
  const harness = createHarness({
    moveBeforeRefCheck: true,
    independentSameBlob: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(harness.pending(), true);
  assert.equal(
    harness.calls.some((call) => typeof call === "object" && call.path.startsWith("/compare/")),
    true,
  );
});

test("keeps pending when an ambiguous ref response did not publish the blob", () => {
  const harness = createHarness({
    patchThrows: true,
    patchApplied: false,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(harness.pending(), true);
});

test("keeps pending when GitHub cannot verify the ancestry after an ambiguous ref response", () => {
  const harness = createHarness({
    patchThrows: true,
    patchApplied: false,
    failAt: 11,
    dataJS: generatedDataJS([product("W0001", [])]),
  });

  const result = harness.sandbox.processPendingCatalogPublication();

  assert.equal(result.success, false);
  assert.equal(harness.pending(), true);
});

test("keeps or restores pending on API failures and reports pending-clear failure", () => {
  for (const failAt of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const harness = createHarness({
      failAt,
      dataJS: generatedDataJS([product("W0001", [])]),
    });
    const result = harness.sandbox.processPendingCatalogPublication();
    assert.equal(result.success, false, "API call " + failAt + " should fail");
    assert.equal(harness.pending(), true, "pending should remain after API call " + failAt);
  }

  const clearFailure = createHarness({
    clearFailsAfterDelete: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });
  const clearResult = clearFailure.sandbox.processPendingCatalogPublication();
  assert.equal(clearResult.success, false);
  assert.equal(clearResult.published, true);
  assert.equal(clearResult.pendingRestored, true);
  assert.equal(clearFailure.pending(), true);

  const restoreFailure = createHarness({
    clearFailsAfterDelete: true,
    restoreFails: true,
    dataJS: generatedDataJS([product("W0001", [])]),
  });
  const restoreResult = restoreFailure.sandbox.processPendingCatalogPublication();
  assert.equal(restoreResult.success, false);
  assert.equal(restoreResult.published, true);
  assert.equal(restoreResult.pendingRestored, false);
  assert.equal(restoreFailure.pending(), false);
});
