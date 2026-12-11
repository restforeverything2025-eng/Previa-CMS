const test = require("node:test");
const assert = require("node:assert/strict");

const orderHelpers = require("../Orders.js");
const archiveService = require("../ArchiveService.js");
const restoreService = require("../RestoreService.js");

function createSheet(id, rows) {
  return {
    rows,
    getSheetId: () => id,
    getLastColumn: () => Math.max(...rows.map(row => row.length)),
    getLastRow: () => rows.length,
    getDataRange: () => ({ getValues: () => rows.map(row => row.slice()) })
  };
}

function createRuntime(sheetRows, { waitLock = () => {}, onBatch = null } = {}) {
  const sheets = {
    Products: createSheet(1, sheetRows.Products),
    Archive: createSheet(2, sheetRows.Archive)
  };
  let releaseCount = 0;
  let batchCount = 0;
  let lockHeld = false;
  globalThis.withProductStateLock = orderHelpers.withProductStateLock;
  globalThis.moveProductRowBetweenSheets = orderHelpers.moveProductRowBetweenSheets;
  globalThis.reconcileProductMoveAfterSheetError_ = archiveService.reconcileProductMoveAfterSheetError_;
  globalThis.getConfig = () => ({ products_sheet: "Products", archive_sheet: "Archive", products_folder_id: "products", archive_folder_id: "archive" });
  globalThis.getProductsColumnIndex = headers => ({ sku: headers.indexOf("sku"), status: headers.indexOf("status") });
  globalThis.SpreadsheetApp = {
    getActiveSpreadsheet: () => ({
      getId: () => "spreadsheet-test",
      getSheetByName: name => sheets[name] || null
    })
  };
  globalThis.LockService = {
    getScriptLock: () => ({
      waitLock(timeout) {
        if (lockHeld) throw new Error("lock is already held");
        waitLock(timeout);
        lockHeld = true;
      },
      releaseLock() {
        if (lockHeld) lockHeld = false;
        releaseCount += 1;
      }
    })
  };
  globalThis.Sheets = {
    Spreadsheets: {
      batchUpdate: body => {
        batchCount += 1;
        if (onBatch) return onBatch(body, sheets);
        const [copy, deletion] = body.requests;
        const sourceId = copy.copyPaste.source.sheetId;
        const destinationId = copy.copyPaste.destination.sheetId;
        const source = Object.values(sheets).find(sheet => sheet.getSheetId() === sourceId);
        const destination = Object.values(sheets).find(sheet => sheet.getSheetId() === destinationId);
        const row = source.rows[copy.copyPaste.source.startRowIndex].slice();
        destination.rows.splice(copy.copyPaste.destination.startRowIndex, 0, row);
        source.rows.splice(deletion.deleteDimension.range.startIndex, 1);
        return { replies: [{}, {}] };
      }
    }
  };
  return {
    sheets,
    get batchCount() { return batchCount; },
    get releaseCount() { return releaseCount; },
    get lockHeld() { return lockHeld; }
  };
}

test("archive rereads the target row after acquiring the shared ScriptLock", () => {
  let runtime;
  runtime = createRuntime({
    Products: [["id", "sku", "status"], ["1", "SKU-A", "available"], ["2", "SKU-B", "available"]],
    Archive: [["id", "sku", "status"]]
  }, {
    waitLock() {
      // Models a prior sheet-row change completing while this call waited.
      runtime.sheets.Products.rows.splice(1, 1);
    }
  });
  globalThis.getConfig = () => ({ products_sheet: "Products", archive_sheet: "Archive" });

  archiveService.moveProductRow("SKU-B");

  assert.deepEqual(runtime.sheets.Archive.rows[1], ["2", "SKU-B", "available"]);
  assert.deepEqual(runtime.sheets.Products.rows, [["id", "sku", "status"]]);
  assert.equal(runtime.batchCount, 1);
  assert.equal(runtime.releaseCount, 1);
});

function createDrive({ failSourceRemove = false, failDestinationRemove = false } = {}) {
  const folder = { name: "SKU-A", getId: () => "folder-a" };
  const parents = { products: new Set(), archive: new Set([folder]) };
  let failRemove = failSourceRemove;
  const makeParent = key => ({
    getFoldersByName: name => makeFolderIterator(parents[key], name),
    getFolders: () => {
      const values = Array.from(parents[key]);
      let index = 0;
      return { hasNext: () => index < values.length, next: () => values[index++] };
    },
    addFolder(item) { parents[key].add(item); },
    removeFolder(item) {
      if (key === "archive" && failDestinationRemove) throw new Error("injected destination rollback failure");
      if (key === "archive" && failRemove) { failRemove = false; throw new Error("injected source removal failure"); }
      parents[key].delete(item);
    }
  });
  const products = makeParent("products");
  const archive = makeParent("archive");
  globalThis.getProductsFolder = () => products;
  globalThis.getArchiveFolder = () => archive;
  globalThis.moveProductFolderBetweenParents_ = archiveService.moveProductFolderBetweenParents_;
  globalThis.DriveApp = { getFolderById: id => id === "products" ? products : archive };
  return { parents, folder, products, archive };
}

test("restore rejects an already active SKU without changing Drive or Sheets", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"], ["SKU-A", "available"]] });
  const drive = createDrive();
  assert.throws(() => restoreService.restoreProduct("SKU-A"), /Product is already active: SKU-A/);
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.equal(drive.parents.products.has(drive.folder), false);
  assert.equal(runtime.batchCount, 0);
  assert.equal(runtime.sheets.Products.rows.length, 2);
  assert.equal(runtime.sheets.Archive.rows.length, 2);
});

test("repeated restore fails after first successful restore and keeps one active SKU", () => {
  const runtime = createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] });
  const drive = createDrive();
  assert.match(restoreService.restoreProduct("SKU-A"), /restored successfully/);
  assert.throws(() => restoreService.restoreProduct("SKU-A"), /Archived product folder not found|Product is already active/);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), false);
});

test("two concurrent restore requests produce one active row and one Drive parent", async () => {
  const runtime = createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] });
  const drive = createDrive();
  const request = () => new Promise(resolve => setImmediate(() => {
    try { resolve({ ok: true, value: restoreService.restoreProduct("SKU-A") }); }
    catch (error) { resolve({ ok: false, error }); }
  }));
  const outcomes = await Promise.all([request(), request()]);
  assert.equal(outcomes.filter(result => result.ok).length, 1);
  assert.equal(outcomes.filter(result => !result.ok).length, 1);
  assert.match(outcomes.find(result => !result.ok).error.message, /Product is already active|Archived product folder not found/);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(runtime.sheets.Archive.rows.filter(row => row[0] === "SKU-A").length, 0);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), false);
});

test("restore and reservation serialize on the shared lock; reservation observes active SKU", () => {
  let runtime;
  runtime = createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] });
  const drive = createDrive();
  let held = false;
  globalThis.LockService = { getScriptLock: () => ({ waitLock() { held = true; }, releaseLock() { held = false; } }) };
  const restored = restoreService.restoreProduct("SKU-A");
  const plan = orderHelpers.getProductReservationPlan({ getSheetByName: name => runtime.sheets[name] }, [{ sku: "SKU-A" }]);
  assert.equal(held, false);
  assert.equal(restored.includes("restored successfully"), true);
  assert.equal(plan.success, true);
  assert.equal(runtime.sheets.Products.rows[1][0], "SKU-A");
  assert.equal(drive.parents.products.has(drive.folder), true);
});

test("archive and reservation serialize; archived SKU cannot be reserved", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive({ failSourceRemove: false });
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  const archived = archiveService.archiveProduct("SKU-A");
  const plan = orderHelpers.getProductReservationPlan({ getSheetByName: name => runtime.sheets[name] }, [{ sku: "SKU-A" }]);
  assert.match(archived, /archived successfully/);
  assert.equal(plan.success, false);
  assert.match(plan.errors[0], /Product not found/);
  assert.equal(runtime.sheets.Products.rows.length, 1);
  assert.equal(runtime.sheets.Archive.rows[1][0], "SKU-A");
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.equal(drive.parents.products.has(drive.folder), false);
});

test("Drive source removal failure rolls back destination link and preserves Sheets", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  // Inject failure for the source parent (Products); destination is Archive.
  const originalRemove = drive.products.removeFolder;
  drive.products.removeFolder = () => { throw new Error("injected source removal failure"); };
  assert.throws(() => archiveService.archiveProduct("SKU-A"), /Drive source removal failed/);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), false);
  assert.deepEqual(runtime.sheets.Products.rows[1], ["SKU-A", "available"]);
  assert.equal(runtime.sheets.Archive.rows.length, 1);
  drive.products.removeFolder = originalRemove;
});

test("Drive compensation failure reports both parent links and preserves row state", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive({ failDestinationRemove: true });
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  drive.products.removeFolder = () => { throw new Error("injected source removal failure"); };
  assert.throws(() => archiveService.archiveProduct("SKU-A"), /source=true, destination=true/);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.deepEqual(runtime.sheets.Products.rows[1], ["SKU-A", "available"]);
  assert.equal(runtime.sheets.Archive.rows.length, 1);
});

test("Archive treats removeFolder mutation followed by an exception as a completed move", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  drive.products.removeFolder = item => {
    drive.parents.products.delete(item);
    throw new Error("ambiguous response after source unlink");
  };

  assert.match(archiveService.archiveProduct("SKU-A"), /archived successfully/);
  assert.equal(drive.parents.products.has(drive.folder), false);
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 0);
  assert.equal(runtime.sheets.Archive.rows.filter(row => row[0] === "SKU-A").length, 1);
});

test("Restore treats removeFolder mutation followed by an exception as a completed move", () => {
  const runtime = createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] });
  const drive = createDrive();
  drive.archive.removeFolder = item => {
    drive.parents.archive.delete(item);
    throw new Error("ambiguous response after source unlink");
  };

  assert.match(restoreService.restoreProduct("SKU-A"), /restored successfully/);
  assert.equal(drive.parents.archive.has(drive.folder), false);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(runtime.sheets.Archive.rows.filter(row => row[0] === "SKU-A").length, 0);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);
});

test("Archive treats addFolder mutation followed by an exception as a completed move", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  drive.archive.addFolder = item => {
    drive.parents.archive.add(item);
    throw new Error("ambiguous response after destination link");
  };

  assert.match(archiveService.archiveProduct("SKU-A"), /archived successfully/);
  assert.equal(drive.parents.products.has(drive.folder), false);
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.equal(runtime.sheets.Products.rows.some(row => row[0] === "SKU-A"), false);
  assert.equal(runtime.sheets.Archive.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(runtime.lockHeld, false);
});

test("Restore treats addFolder mutation followed by an exception as a completed move", () => {
  const runtime = createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] });
  const drive = createDrive();
  drive.products.addFolder = item => {
    drive.parents.products.add(item);
    throw new Error("ambiguous response after destination link");
  };

  assert.match(restoreService.restoreProduct("SKU-A"), /restored successfully/);
  assert.equal(drive.parents.archive.has(drive.folder), false);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(runtime.sheets.Archive.rows.some(row => row[0] === "SKU-A"), false);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(runtime.lockHeld, false);
});

test("Drive state read failure is surfaced and leaves the known parent state unchanged", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  drive.archive.addFolder = item => {
    drive.parents.archive.add(item);
    throw new Error("ambiguous response after destination link");
  };
  drive.archive.getFolders = () => { throw new Error("injected parent enumeration failure"); };

  let caught;
  try { archiveService.archiveProduct("SKU-A"); } catch (error) { caught = error; }
  assert.ok(caught, "operation must not report success when Drive state cannot be inspected");
  assert.match(caught.message, /Archive failed: injected parent enumeration failure/);
  assert.equal(runtime.lockHeld, false);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(runtime.sheets.Archive.rows.some(row => row[0] === "SKU-A"), false);
  // The mock can inspect its backing state even though the service's parent enumeration failed.
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), true);
});

test("Archive batchUpdate that applies then throws is accepted only after both systems verify", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] }, {
    onBatch(body, sheets) {
      const [copy, deletion] = body.requests;
      const source = Object.values(sheets).find(sheet => sheet.getSheetId() === copy.copyPaste.source.sheetId);
      const destination = Object.values(sheets).find(sheet => sheet.getSheetId() === copy.copyPaste.destination.sheetId);
      destination.rows.splice(copy.copyPaste.destination.startRowIndex, 0, source.rows[copy.copyPaste.source.startRowIndex].slice());
      source.rows.splice(deletion.deleteDimension.range.startIndex, 1);
      throw new Error("ambiguous response after Sheets commit");
    }
  });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);

  const result = archiveService.archiveProduct("SKU-A");
  assert.match(result, /completed after state verification/);
  assert.match(result, /ambiguous response after Sheets commit/);
  assert.equal(runtime.sheets.Products.rows.some(row => row[0] === "SKU-A"), false);
  assert.equal(runtime.sheets.Archive.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(drive.parents.products.has(drive.folder), false);
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.equal(runtime.lockHeld, false);
});

test("Restore batchUpdate that applies then throws is accepted only after both systems verify", () => {
  const runtime = createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] }, {
    onBatch(body, sheets) {
      const [copy, deletion] = body.requests;
      const source = Object.values(sheets).find(sheet => sheet.getSheetId() === copy.copyPaste.source.sheetId);
      const destination = Object.values(sheets).find(sheet => sheet.getSheetId() === copy.copyPaste.destination.sheetId);
      destination.rows.splice(copy.copyPaste.destination.startRowIndex, 0, source.rows[copy.copyPaste.source.startRowIndex].slice());
      source.rows.splice(deletion.deleteDimension.range.startIndex, 1);
      throw new Error("ambiguous response after Sheets commit");
    }
  });
  const drive = createDrive();

  const result = restoreService.restoreProduct("SKU-A");
  assert.match(result, /completed after state verification/);
  assert.match(result, /ambiguous response after Sheets commit/);
  assert.equal(runtime.sheets.Archive.rows.some(row => row[0] === "SKU-A"), false);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);
  assert.equal(drive.parents.archive.has(drive.folder), false);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(runtime.lockHeld, false);
});

test("Drive move resolves all four observed source and destination states safely", () => {
  // source=true, destination=false: normal move completes at destination only.
  {
    const drive = createDrive();
    drive.parents.archive.delete(drive.folder);
    drive.parents.products.add(drive.folder);
    archiveService.moveProductFolderBetweenParents_("SKU-A", drive.products, drive.archive);
    assert.equal(drive.parents.products.has(drive.folder), false);
    assert.equal(drive.parents.archive.has(drive.folder), true);
  }
  // source=true, destination=true: remove only source, retaining destination.
  {
    const drive = createDrive();
    drive.parents.products.add(drive.folder);
    archiveService.moveProductFolderBetweenParents_("SKU-A", drive.products, drive.archive);
    assert.equal(drive.parents.products.has(drive.folder), false);
    assert.equal(drive.parents.archive.has(drive.folder), true);
  }
  // source=false, destination=true: idempotent retry reports completion.
  {
    const drive = createDrive();
    archiveService.moveProductFolderBetweenParents_("SKU-A", drive.products, drive.archive);
    assert.equal(drive.parents.products.has(drive.folder), false);
    assert.equal(drive.parents.archive.has(drive.folder), true);
  }
  // source=false, destination=false: no mutation is attempted and an error is reported.
  {
    const drive = createDrive();
    drive.parents.archive.delete(drive.folder);
    assert.throws(() => archiveService.moveProductFolderBetweenParents_("SKU-A", drive.products, drive.archive), /source=false, destination=false/);
    assert.equal(drive.parents.products.has(drive.folder), false);
    assert.equal(drive.parents.archive.has(drive.folder), false);
  }
});

for (const status of ["reserved", "RESERVED", " reserved "]) {
  test(`archive rejects reserved status ${JSON.stringify(status)}`, () => {
    const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", status]], Archive: [["sku", "status"]] });
    const drive = createDrive();
    drive.parents.archive.delete(drive.folder);
    drive.parents.products.add(drive.folder);
    assert.throws(() => archiveService.archiveProduct("SKU-A"), /Product is reserved: SKU-A/);
    assert.equal(drive.parents.products.has(drive.folder), true);
    assert.equal(drive.parents.archive.has(drive.folder), false);
    assert.equal(runtime.sheets.Products.rows.length, 2);
    assert.equal(runtime.sheets.Archive.rows.length, 1);
  });
}

test("archive accepts an available status with surrounding spaces", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", " available "]], Archive: [["sku", "status"]] });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  assert.match(archiveService.archiveProduct("SKU-A"), /archived successfully/);
  assert.equal(runtime.sheets.Products.rows.length, 1);
  assert.equal(runtime.sheets.Archive.rows[1][0], "SKU-A");
});

test("Drive failure releases ScriptLock and the next archive request can acquire it", () => {
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);
  const originalRemove = drive.products.removeFolder;
  drive.products.removeFolder = () => { throw new Error("injected Drive error"); };

  assert.throws(() => archiveService.archiveProduct("SKU-A"), /Drive source removal failed/);
  assert.equal(runtime.lockHeld, false);
  assert.equal(runtime.releaseCount, 1);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), false);

  drive.products.removeFolder = originalRemove;
  assert.match(archiveService.archiveProduct("SKU-A"), /archived successfully/);
  assert.equal(runtime.lockHeld, false);
  assert.equal(runtime.releaseCount, 2);
});

test("Sheets batchUpdate failure releases ScriptLock and the next archive request can acquire it", () => {
  let failOnce = true;
  const runtime = createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] }, {
    onBatch(body, sheets) {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected Sheets batchUpdate failure");
      }
      const [copy, deletion] = body.requests;
      const source = Object.values(sheets).find(sheet => sheet.getSheetId() === copy.copyPaste.source.sheetId);
      const destination = Object.values(sheets).find(sheet => sheet.getSheetId() === copy.copyPaste.destination.sheetId);
      const row = source.rows[copy.copyPaste.source.startRowIndex].slice();
      destination.rows.splice(copy.copyPaste.destination.startRowIndex, 0, row);
      source.rows.splice(deletion.deleteDimension.range.startIndex, 1);
      return { replies: [{}, {}] };
    }
  });
  const drive = createDrive();
  drive.parents.archive.delete(drive.folder);
  drive.parents.products.add(drive.folder);

  assert.throws(() => archiveService.archiveProduct("SKU-A"), /injected Sheets batchUpdate failure/);
  assert.equal(runtime.lockHeld, false);
  assert.equal(runtime.releaseCount, 1);
  assert.equal(drive.parents.products.has(drive.folder), true);
  assert.equal(drive.parents.archive.has(drive.folder), false);
  assert.equal(runtime.sheets.Products.rows.filter(row => row[0] === "SKU-A").length, 1);

  assert.match(archiveService.archiveProduct("SKU-A"), /archived successfully/);
  assert.equal(runtime.lockHeld, false);
  assert.equal(runtime.releaseCount, 2);
  assert.equal(drive.parents.products.has(drive.folder), false);
  assert.equal(drive.parents.archive.has(drive.folder), true);
  assert.equal(runtime.sheets.Archive.rows.filter(row => row[0] === "SKU-A").length, 1);
});

test("restore rereads the target row after acquiring the shared ScriptLock", () => {
  let runtime;
  runtime = createRuntime({
    Products: [["id", "sku", "status"], ["3", "SKU-C", "available"]],
    Archive: [["id", "sku", "status"], ["1", "SKU-A", "available"], ["2", "SKU-B", "available"]]
  }, {
    waitLock() {
      runtime.sheets.Archive.rows.splice(1, 1);
    }
  });
  globalThis.getConfig = () => ({ products_sheet: "Products", archive_sheet: "Archive" });
  globalThis.getProductsColumnIndex = () => ({ sku: 1 });

  restoreService.moveProductRowBack("SKU-B");

  assert.deepEqual(runtime.sheets.Products.rows[2], ["2", "SKU-B", "available"]);
  assert.deepEqual(runtime.sheets.Archive.rows, [["id", "sku", "status"]]);
  assert.equal(runtime.batchCount, 1);
  assert.equal(runtime.releaseCount, 1);
});

test("archive lock timeout changes neither sheet rows nor Drive folders", () => {
  const runtime = createRuntime({
    Products: [["id", "sku", "status"], ["1", "SKU-A", "available"]],
    Archive: [["id", "sku", "status"]]
  }, { waitLock() { throw new Error("lock timeout"); } });
  let driveCalls = 0;
  globalThis.getConfig = () => ({ products_folder_id: "products", archive_folder_id: "archive" });
  globalThis.DriveApp = { getFolderById() { driveCalls += 1; throw new Error("unexpected Drive call"); } };

  assert.throws(() => archiveService.archiveProduct("SKU-A"), /Archive failed: lock timeout/);
  assert.deepEqual(runtime.sheets.Products.rows, [["id", "sku", "status"], ["1", "SKU-A", "available"]]);
  assert.deepEqual(runtime.sheets.Archive.rows, [["id", "sku", "status"]]);
  assert.equal(runtime.batchCount, 0);
  assert.equal(driveCalls, 0);
  assert.equal(runtime.releaseCount, 0);
});

test("archive refuses to remove a product that became reserved before lock acquisition", () => {
  let runtime;
  runtime = createRuntime({
    Products: [["id", "sku", "status"], ["1", "SKU-A", "available"]],
    Archive: [["id", "sku", "status"]]
  }, {
    waitLock() {
      runtime.sheets.Products.rows[1][2] = "reserved";
    }
  });
  let driveCalls = 0;
  globalThis.getConfig = () => ({ products_folder_id: "products", archive_folder_id: "archive" });
  globalThis.DriveApp = { getFolderById() { driveCalls += 1; throw new Error("unexpected Drive call"); } };

  assert.throws(() => archiveService.archiveProduct("SKU-A"), /Archive failed: Product is reserved/);
  assert.deepEqual(runtime.sheets.Products.rows, [["id", "sku", "status"], ["1", "SKU-A", "reserved"]]);
  assert.deepEqual(runtime.sheets.Archive.rows, [["id", "sku", "status"]]);
  assert.equal(runtime.batchCount, 0);
  assert.equal(driveCalls, 0);
});

test("restore lock timeout does not touch Drive or Sheets", () => {
  const runtime = createRuntime({
    Products: [["id", "sku", "status"]],
    Archive: [["id", "sku", "status"], ["1", "SKU-A", "available"]]
  }, { waitLock() { throw new Error("lock timeout"); } });
  const folder = { name: "SKU-A" };
  const archiveFolders = new Set([folder]);
  const productFolders = new Set();
  const archiveFolder = {
    getFoldersByName: name => makeFolderIterator(archiveFolders, name),
    addFolder: item => { archiveFolders.add(item); },
    removeFolder: item => { archiveFolders.delete(item); }
  };
  const productsFolder = {
    getFoldersByName: name => makeFolderIterator(productFolders, name),
    addFolder: item => { productFolders.add(item); },
    removeFolder: item => { productFolders.delete(item); }
  };
  globalThis.getArchiveFolder = () => archiveFolder;
  globalThis.getProductsFolder = () => productsFolder;
  globalThis.getConfig = () => ({
    products_sheet: "Products",
    archive_sheet: "Archive",
    products_folder_id: "products",
    archive_folder_id: "archive"
  });
  globalThis.getProductsColumnIndex = () => ({ sku: 1 });
  globalThis.moveProductFolder = archiveService.moveProductFolder;
  globalThis.DriveApp = {
    getFolderById: id => id === "products" ? productsFolder : archiveFolder
  };

  assert.throws(() => restoreService.restoreProduct("SKU-A"), /Restore failed: lock timeout/);
  assert.equal(archiveFolders.has(folder), true);
  assert.equal(productFolders.has(folder), false);
  assert.deepEqual(runtime.sheets.Products.rows, [["id", "sku", "status"]]);
  assert.deepEqual(runtime.sheets.Archive.rows, [["id", "sku", "status"], ["1", "SKU-A", "available"]]);
  assert.equal(runtime.batchCount, 0);
  assert.equal(runtime.releaseCount, 0);
});

function makeFolderIterator(folders, name) {
  const found = Array.from(folders).filter(folder => folder.name === name);
  let index = 0;
  return {
    hasNext: () => index < found.length,
    next: () => found[index++]
  };
}

function createMoveScenario(operation, onBatch) {
  const runtime = operation === "Archive"
    ? createRuntime({ Products: [["sku", "status"], ["SKU-A", "available"]], Archive: [["sku", "status"]] }, { onBatch })
    : createRuntime({ Products: [["sku", "status"]], Archive: [["sku", "status"], ["SKU-A", "available"]] }, { onBatch });
  const drive = createDrive();
  if (operation === "Archive") {
    drive.parents.archive.delete(drive.folder);
    drive.parents.products.add(drive.folder);
  }
  return {
    runtime,
    drive,
    run: () => operation === "Archive" ? archiveService.archiveProduct("SKU-A") : restoreService.restoreProduct("SKU-A"),
    sourceSheet: operation === "Archive" ? runtime.sheets.Products : runtime.sheets.Archive,
    destinationSheet: operation === "Archive" ? runtime.sheets.Archive : runtime.sheets.Products,
    sourceDrive: operation === "Archive" ? drive.products : drive.archive,
    destinationDrive: operation === "Archive" ? drive.archive : drive.products
  };
}

function applyRowMove(body, sheets, { copy = true, remove = true } = {}) {
  const [copyRequest, deleteRequest] = body.requests;
  const source = Object.values(sheets).find(sheet => sheet.getSheetId() === copyRequest.copyPaste.source.sheetId);
  const destination = Object.values(sheets).find(sheet => sheet.getSheetId() === copyRequest.copyPaste.destination.sheetId);
  if (copy) destination.rows.splice(copyRequest.copyPaste.destination.startRowIndex, 0, source.rows[copyRequest.copyPaste.source.startRowIndex].slice());
  if (remove) source.rows.splice(deleteRequest.deleteDimension.range.startIndex, 1);
}

for (const operation of ["Archive", "Restore"]) {
  test(`${operation} batchUpdate failure before mutation restores the original Drive and Sheets state`, () => {
    const scenario = createMoveScenario(operation, () => { throw new Error("batch failed before apply"); });
    assert.throws(() => scenario.run(), /batch failed before apply/);
    assert.equal(scenario.sourceSheet.rows.filter(row => row[0] === "SKU-A").length, 1);
    assert.equal(scenario.destinationSheet.rows.some(row => row[0] === "SKU-A"), false);
    assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), true);
    assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), false);
    assert.equal(scenario.runtime.lockHeld, false);
  });

  test(`${operation} trusts verified destination Sheets state and repairs a source-only Drive folder`, () => {
    let drive;
    const scenario = createMoveScenario(operation, (body, sheets) => {
      applyRowMove(body, sheets);
      const sourceKey = operation === "Archive" ? "products" : "archive";
      const destinationKey = operation === "Archive" ? "archive" : "products";
      drive.parents[sourceKey].add(drive.folder);
      drive.parents[destinationKey].delete(drive.folder);
      throw new Error("batch applied with ambiguous response");
    });
    drive = scenario.drive;
    const result = scenario.run();
    assert.match(result, /completed after state verification/);
    assert.match(result, /batch applied with ambiguous response/);
    assert.equal(scenario.sourceSheet.rows.some(row => row[0] === "SKU-A"), false);
    assert.equal(scenario.destinationSheet.rows.filter(row => row[0] === "SKU-A").length, 1);
    assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), false);
    assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), true);
    assert.equal(scenario.runtime.lockHeld, false);
  });

  for (const sheetState of ["both", "neither"]) {
    test(`${operation} refuses Drive compensation when SKU is in ${sheetState} Sheets`, () => {
      const scenario = createMoveScenario(operation, (body, sheets) => {
        applyRowMove(body, sheets, sheetState === "both" ? { copy: true, remove: false } : { copy: false, remove: true });
        throw new Error("ambiguous batch response");
      });
      assert.throws(() => scenario.run(), /duplicated or missing; no Drive compensation attempted/);
      assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), false);
      assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), true);
      assert.equal(scenario.runtime.lockHeld, false);
    });
  }

  test(`${operation} reports a missing Drive folder without claiming recovery`, () => {
    let scenario;
    scenario = createMoveScenario(operation, () => {
      scenario.drive.parents.products.delete(scenario.drive.folder);
      scenario.drive.parents.archive.delete(scenario.drive.folder);
      throw new Error("batch response unknown");
    });
    assert.throws(() => scenario.run(), error => {
      assert.match(error.message, /batch response unknown/);
      assert.match(error.message, /Drive folder is missing; no safe repair is possible/);
      assert.match(error.message, /Drive \[source=false, destination=false\]/);
      return true;
    });
    assert.equal(scenario.sourceSheet.rows.filter(row => row[0] === "SKU-A").length, 1);
    assert.equal(scenario.destinationSheet.rows.some(row => row[0] === "SKU-A"), false);
    assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), false);
    assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), false);
    assert.equal(scenario.runtime.lockHeld, false);
  });

  test(`${operation} does not compensate if Sheets cannot be reread`, () => {
    const scenario = createMoveScenario(operation, (body, sheets) => {
      scenario.sourceSheet.getDataRange = () => { throw new Error("injected Sheets reread failure"); };
      throw new Error("original batch failure");
    });
    assert.throws(() => scenario.run(), error => {
      assert.match(error.message, /original batch failure/);
      assert.match(error.message, /state verification failed; no Drive compensation attempted/);
      assert.match(error.message, /injected Sheets reread failure/);
      return true;
    });
    assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), false);
    assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), true);
    assert.equal(scenario.runtime.lockHeld, false);
  });

  test(`${operation} does not compensate if Drive state cannot be reread`, () => {
    let scenario;
    scenario = createMoveScenario(operation, () => {
      scenario.destinationDrive.getFoldersByName = () => { throw new Error("injected Drive reread failure"); };
      throw new Error("original batch failure");
    });
    assert.throws(() => scenario.run(), error => {
      assert.match(error.message, /original batch failure/);
      assert.match(error.message, /state verification failed; no Drive compensation attempted/);
      assert.match(error.message, /injected Drive reread failure/);
      return true;
    });
    assert.equal(scenario.sourceSheet.rows.filter(row => row[0] === "SKU-A").length, 1);
    assert.equal(scenario.destinationSheet.rows.some(row => row[0] === "SKU-A"), false);
    assert.equal(scenario.runtime.lockHeld, false);
  });

  test(`${operation} preserves a consistent original state when Drive recovery is ambiguous but verifiable`, () => {
    let scenario;
    scenario = createMoveScenario(operation, () => {
      scenario.sourceDrive.addFolder = item => {
        const sourceKey = operation === "Archive" ? "products" : "archive";
        scenario.drive.parents[sourceKey].add(item);
        throw new Error("recovery add applied then threw");
      };
      throw new Error("original batch failure");
    });
    assert.throws(() => scenario.run(), error => {
      assert.match(error.message, /original batch failure/);
      assert.match(error.message, /original source state is consistent and preserved/);
      assert.match(error.message, /recovery add applied then threw/);
      return true;
    });
    assert.equal(scenario.sourceSheet.rows.filter(row => row[0] === "SKU-A").length, 1);
    assert.equal(scenario.destinationSheet.rows.some(row => row[0] === "SKU-A"), false);
    assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), true);
    assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), false);
    assert.equal(scenario.runtime.lockHeld, false);
  });

  test(`${operation} reports both batch and recovery errors when Drive cannot be reconciled`, () => {
    let scenario;
    scenario = createMoveScenario(operation, () => {
      scenario.sourceDrive.addFolder = item => {
        const sourceKey = operation === "Archive" ? "products" : "archive";
        scenario.drive.parents[sourceKey].add(item);
        throw new Error("recovery add failed after mutation");
      };
      scenario.destinationDrive.removeFolder = () => { throw new Error("recovery source removal failed"); };
      scenario.sourceDrive.removeFolder = () => { throw new Error("recovery rollback failed"); };
      throw new Error("original batch failure");
    });

    assert.throws(() => scenario.run(), error => {
      assert.match(error.message, /original batch failure/);
      assert.match(error.message, /Drive recovery failed/);
      assert.match(error.message, /recovery add failed after mutation/);
      assert.match(error.message, /recovery source removal failed/);
      assert.match(error.message, /recovery rollback failed/);
      return true;
    });
    assert.equal(scenario.sourceSheet.rows.filter(row => row[0] === "SKU-A").length, 1);
    assert.equal(scenario.destinationSheet.rows.some(row => row[0] === "SKU-A"), false);
    assert.equal(scenario.sourceDrive.getFoldersByName("SKU-A").hasNext(), true);
    assert.equal(scenario.destinationDrive.getFoldersByName("SKU-A").hasNext(), true);
    assert.equal(scenario.runtime.lockHeld, false);
  });
}
