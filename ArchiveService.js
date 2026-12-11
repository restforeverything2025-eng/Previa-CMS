/**
 * PREVIA Archive Service
 * Archives products and manages their lifecycle across Sheets and Drive.
 */

function archiveProduct(sku) {
  try { return withProductStateLock(() => archiveProductLocked_(sku)); }
  catch (error) { if (String(error.message).startsWith("Archive failed:")) throw error; throw new Error("Archive failed: " + error.message); }
}

function archiveProductLocked_(sku) {
  try {
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const productsSheet = spreadsheet.getSheetByName(getConfig().products_sheet || "Products");
    const archiveSheet = spreadsheet.getSheetByName(getConfig().archive_sheet || "Archive");
    const row = findProductRow_(productsSheet, sku);
    if (!row) throw new Error("Product not found: " + sku);
    if (row.status.trim().toLowerCase() === "reserved") throw new Error("Product is reserved: " + sku);

    moveProductFolderBetweenParents_(sku, getProductsFolder_(), getArchiveFolder_());
    try {
      moveProductRowBetweenSheets(spreadsheet, productsSheet, archiveSheet, row.rowIndex);
    } catch (sheetError) {
      return reconcileProductMoveAfterSheetError_({
        operation: "Archive",
        sku,
        sourceSheet: productsSheet,
        destinationSheet: archiveSheet,
        sourceFolder: getProductsFolder_(),
        destinationFolder: getArchiveFolder_(),
        batchError: sheetError
      });
    }
    return `PREVIA CMS\n\nProduct archived successfully.\n\nSKU: ${sku}\n\n✓ Google Sheets updated\n✓ Google Drive updated`;
  } catch (error) {
    throw new Error("Archive failed: " + error.message);
  }
}

function findProductRow_(sheet, sku) {
  if (!sheet) throw new Error("Products sheet is missing.");
  const data = sheet.getDataRange().getValues();
  if (!data.length) throw new Error("Products sheet is empty.");
  const headers = data[0];
  const skuIndex = headers.indexOf("sku");
  const statusIndex = headers.indexOf("status");
  if (skuIndex < 0 || statusIndex < 0) throw new Error("Products sheet must contain sku and status headers.");
  for (let i = 1; i < data.length; i += 1) {
    if (String(data[i][skuIndex]).trim() === String(sku).trim()) {
      return { rowIndex: i, skuIndex, statusIndex, status: String(data[i][statusIndex] || "") };
    }
  }
  return null;
}

function moveProductRow(sku) {
  return withProductStateLock(() => moveProductRowLocked_(sku));
}

function moveProductRowLocked_(sku) {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const config = typeof getConfig === "function" ? getConfig() : {};
  const productsSheet = spreadsheet.getSheetByName(config.products_sheet || "Products");
  const archiveSheet = spreadsheet.getSheetByName(config.archive_sheet || "Archive");
  const row = findProductRow_(productsSheet, sku);
  if (!row) throw new Error("Product not found: " + sku);
  if (row.status.trim().toLowerCase() === "reserved") throw new Error("Product is reserved: " + sku);
  return moveProductRowBetweenSheets(spreadsheet, productsSheet, archiveSheet, row.rowIndex);
}

function getProductsFolder_() {
  return DriveApp.getFolderById(getConfig().products_folder_id);
}

function getArchiveFolder_() {
  return DriveApp.getFolderById(getConfig().archive_folder_id);
}

function moveProductFolder(sku) {
  return withProductStateLock(() => moveProductFolderBetweenParents_(sku, getProductsFolder_(), getArchiveFolder_()));
}

function moveProductFolderBetweenParents_(sku, source, destination, diagnostics) {
  let iterator = source.getFoldersByName(sku);
  let folder;
  if (iterator.hasNext()) {
    folder = iterator.next();
  } else {
    iterator = destination.getFoldersByName(sku);
    if (!iterator.hasNext()) {
      throw new Error("Product folder not found in either parent: " + sku + " (source=false, destination=false)");
    }
    folder = iterator.next();
    const existingState = getFolderParentState_(folder, source, destination);
    if (!existingState.source && existingState.destination) return folder;
    throw new Error("Drive folder has an unexpected parent state for " + sku + " (source=" + existingState.source + ", destination=" + existingState.destination + ")");
  }

  let addError = null;
  try { destination.addFolder(folder); } catch (error) { addError = error; }
  if (addError && diagnostics) diagnostics.push("addFolder reported: " + addError.message);
  let state = getFolderParentState_(folder, source, destination);

  if (state.destination && !state.source) return folder;
  if (!state.destination && state.source) {
    throw new Error("Drive add failed for " + sku + (addError ? ": " + addError.message : ""));
  }
  if (!state.destination && !state.source) {
    throw new Error("Drive folder is in neither parent after add attempt for " + sku + (addError ? ": " + addError.message : ""));
  }

  let removeError = null;
  try { source.removeFolder(folder); } catch (error) { removeError = error; }
  if (removeError && diagnostics) diagnostics.push("removeFolder reported: " + removeError.message);
  state = getFolderParentState_(folder, source, destination);
  // The source removal may have completed even if Drive reported an error.
  // Destination-only is the completed move, so never remove that last link.
  if (state.destination && !state.source) return folder;
  if (!state.source && !state.destination) {
    throw new Error("Drive folder is in neither parent after source removal for " + sku + " (source=false, destination=false)" +
      (addError ? "; destination add: " + addError.message : "") +
      (removeError ? "; source removal: " + removeError.message : ""));
  }
  if (state.source && !state.destination) {
    throw new Error("Drive source removal failed for " + sku + ": " + (removeError ? removeError.message : "destination link disappeared") +
      (addError ? "; destination add: " + addError.message : ""));
  }

  // Both links remain. The source link is confirmed, so attempt to restore the
  // original single-parent state by removing only the destination link.
  let rollbackError = null;
  try { destination.removeFolder(folder); } catch (error) { rollbackError = error; }
  state = getFolderParentState_(folder, source, destination);
  if (state.source && !state.destination) {
    throw new Error("Drive source removal failed for " + sku + ": " + (removeError ? removeError.message : "folder remained in source"));
  }
  if (!state.source && state.destination) return folder;
  throw new Error("Drive move left partial parent links for " + sku + " (source=" + state.source + ", destination=" + state.destination + ")" +
    (addError ? "; destination add: " + addError.message : "") +
    (removeError ? "; source removal: " + removeError.message : "") +
    (rollbackError ? "; destination rollback: " + rollbackError.message : ""));
}

function getFolderParentState_(folder, source, destination) {
  const id = folder.getId();
  return {
    source: folderParentContains_(source, id),
    destination: folderParentContains_(destination, id)
  };
}

function folderParentContains_(parent, folderId) {
  const iterator = parent.getFolders();
  while (iterator.hasNext()) {
    if (iterator.next().getId() === folderId) return true;
  }
  return false;
}

function readProductSheetMoveState_(sku, sourceSheet, destinationSheet) {
  function countSku(sheet) {
    if (!sheet) throw new Error("sheet is missing");
    const data = sheet.getDataRange().getValues();
    if (!data || !data.length) throw new Error("sheet is empty");
    const skuIndex = data[0].indexOf("sku");
    if (skuIndex < 0) throw new Error("sheet has no sku column");
    return data.slice(1).filter(row => String(row[skuIndex]).trim() === String(sku).trim()).length;
  }
  return {
    sourceCount: countSku(sourceSheet),
    destinationCount: countSku(destinationSheet)
  };
}

function inspectProductFolderMoveState_(sku, source, destination) {
  function findByName(parent) {
    const iterator = parent.getFoldersByName(sku);
    return iterator.hasNext() ? iterator.next() : null;
  }
  const sourceMatch = findByName(source);
  const destinationMatch = findByName(destination);
  if (sourceMatch && destinationMatch && sourceMatch.getId() !== destinationMatch.getId()) {
    return { conflict: true, source: true, destination: true, folder: null };
  }
  const folder = sourceMatch || destinationMatch;
  if (!folder) return { conflict: false, source: false, destination: false, folder: null };
  return Object.assign({ conflict: false, folder }, getFolderParentState_(folder, source, destination));
}

function reconcileProductMoveAfterSheetError_(context) {
  const { operation, sku, sourceSheet, destinationSheet, sourceFolder, destinationFolder, batchError } = context;
  let sheetState = null;
  let sheetReadError = null;
  let driveState = null;
  let driveReadError = null;
  try { sheetState = readProductSheetMoveState_(sku, sourceSheet, destinationSheet); }
  catch (error) { sheetReadError = error; }
  try { driveState = inspectProductFolderMoveState_(sku, sourceFolder, destinationFolder); }
  catch (error) { driveReadError = error; }

  const describeSheets = state => state
    ? `source=${state.sourceCount}, destination=${state.destinationCount}`
    : `unknown${sheetReadError ? ` (${sheetReadError.message})` : ""}`;
  const describeDrive = state => state
    ? `source=${state.source}, destination=${state.destination}${state.conflict ? ", duplicate folder names with different IDs" : ""}`
    : `unknown${driveReadError ? ` (${driveReadError.message})` : ""}`;
  const base = `${operation} batchUpdate failed for SKU ${sku}: ${batchError.message}; Sheets [${describeSheets(sheetState)}]; Drive [${describeDrive(driveState)}]`;

  if (sheetReadError || driveReadError) {
    throw new Error(base + "; state verification failed; no Drive compensation attempted");
  }
  if (driveState.conflict) {
    throw new Error(base + "; conflicting Drive folders found; no Drive compensation attempted");
  }

  const sourceOnly = sheetState.sourceCount === 1 && sheetState.destinationCount === 0;
  const destinationOnly = sheetState.sourceCount === 0 && sheetState.destinationCount === 1;
  if (!sourceOnly && !destinationOnly) {
    throw new Error(base + "; Sheets SKU is duplicated or missing; no Drive compensation attempted");
  }

  const desiredInDestination = destinationOnly;
  const recoveryDiagnostics = [];
  const alreadyConsistent = desiredInDestination
    ? driveState.destination && !driveState.source
    : driveState.source && !driveState.destination;
  const recoveryAttempted = !alreadyConsistent;

  if (!alreadyConsistent) {
    if (!driveState.folder) {
      throw new Error(base + "; Drive folder is missing; no safe repair is possible");
    }
    try {
      if (desiredInDestination) {
        moveProductFolderBetweenParents_(sku, sourceFolder, destinationFolder, recoveryDiagnostics);
      } else {
        moveProductFolderBetweenParents_(sku, destinationFolder, sourceFolder, recoveryDiagnostics);
      }
    } catch (error) {
      const recoveryError = error;
      let finalDrive = null;
      let finalSheets = null;
      let finalDriveError = null;
      let finalSheetsError = null;
      try { finalDrive = inspectProductFolderMoveState_(sku, sourceFolder, destinationFolder); }
      catch (readError) { finalDriveError = readError; }
      try { finalSheets = readProductSheetMoveState_(sku, sourceSheet, destinationSheet); }
      catch (readError) { finalSheetsError = readError; }
      throw new Error(base + `; Drive recovery failed: ${recoveryError.message}; final Sheets [${describeSheets(finalSheets)}]` +
        `; final Drive [${describeDrive(finalDrive)}]` +
        (recoveryDiagnostics.length ? `; Drive recovery diagnostics: ${recoveryDiagnostics.join("; ")}` : "") +
        (finalSheetsError ? `; final Sheets read error: ${finalSheetsError.message}` : "") +
        (finalDriveError ? `; final Drive read error: ${finalDriveError.message}` : ""));
    }
  }

  let finalSheets;
  let finalDrive;
  try {
    finalSheets = readProductSheetMoveState_(sku, sourceSheet, destinationSheet);
    finalDrive = inspectProductFolderMoveState_(sku, sourceFolder, destinationFolder);
  } catch (error) {
    throw new Error(base + `; post-recovery verification failed: ${error.message}; operation state is uncertain`);
  }
  const finalDestinationOnly = finalSheets.sourceCount === 0 && finalSheets.destinationCount === 1 &&
    finalDrive.destination && !finalDrive.source && !finalDrive.conflict;
  const finalSourceOnly = finalSheets.sourceCount === 1 && finalSheets.destinationCount === 0 &&
    finalDrive.source && !finalDrive.destination && !finalDrive.conflict;
  if (!finalDestinationOnly && !finalSourceOnly) {
    throw new Error(base + `; post-recovery state is inconsistent: Sheets [source=${finalSheets.sourceCount}, destination=${finalSheets.destinationCount}]` +
      `; Drive [source=${finalDrive.source}, destination=${finalDrive.destination}${finalDrive.conflict ? ", conflicting folders" : ""}]`);
  }

  if (finalDestinationOnly) {
    return `PREVIA CMS\n\n${operation} completed after state verification.\n\nSKU: ${sku}\n\n` +
      `Verified Sheets [source=${finalSheets.sourceCount}, destination=${finalSheets.destinationCount}] and Drive [source=${finalDrive.source}, destination=${finalDrive.destination}]. ` +
      `${recoveryAttempted ? "Drive was reconciled to match Sheets." : "Drive already matched Sheets."} ` +
      `Sheets batchUpdate error: ${batchError.message}` +
      (recoveryDiagnostics.length ? `; Drive recovery diagnostics: ${recoveryDiagnostics.join("; ")}` : "");
  }
  throw new Error(base + "; original source state is consistent and preserved; operation was not completed" +
    (recoveryDiagnostics.length ? "; Drive recovery diagnostics: " + recoveryDiagnostics.join("; ") : ""));
}

function testArchiveProduct() { archiveProduct("W0014"); }

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    archiveProduct,
    moveProductRow,
    moveProductFolder,
    moveProductFolderBetweenParents_,
    reconcileProductMoveAfterSheetError_,
    readProductSheetMoveState_,
    inspectProductFolderMoveState_
  };
}
