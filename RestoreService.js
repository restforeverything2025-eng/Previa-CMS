/** Restores an archived product. */
function restoreProduct(sku) {
  try { return withProductStateLock(() => restoreProductLocked_(sku)); }
  catch (error) { if (String(error.message).startsWith("Restore failed:")) throw error; throw new Error("Restore failed: " + error.message); }
}

function restoreProductLocked_(sku) {
  try {
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const config = getConfig();
    const productsSheet = spreadsheet.getSheetByName(config.products_sheet || "Products");
    const archiveSheet = spreadsheet.getSheetByName(config.archive_sheet || "Archive");
    const productData = productsSheet.getDataRange().getValues();
    const productColumns = getProductsColumnIndex(productData[0]);
    if (productData.slice(1).some(row => String(row[productColumns.sku]).trim() === String(sku).trim())) {
      throw new Error("Product is already active: " + sku);
    }

    const archiveData = archiveSheet.getDataRange().getValues();
    const archiveColumns = getProductsColumnIndex(archiveData[0]);
    let rowIndex = -1;
    for (let i = 1; i < archiveData.length; i += 1) {
      if (String(archiveData[i][archiveColumns.sku]).trim() === String(sku).trim()) { rowIndex = i; break; }
    }
    if (rowIndex < 0) throw new Error("Archived product not found: " + sku);

    moveProductFolderBetweenParents_(sku, getArchiveFolder(), getProductsFolder());
    try {
      moveProductRowBetweenSheets(spreadsheet, archiveSheet, productsSheet, rowIndex);
    } catch (sheetError) {
      return reconcileProductMoveAfterSheetError_({
        operation: "Restore",
        sku,
        sourceSheet: archiveSheet,
        destinationSheet: productsSheet,
        sourceFolder: getArchiveFolder(),
        destinationFolder: getProductsFolder(),
        batchError: sheetError
      });
    }
    return `PREVIA CMS\n\nProduct restored successfully.\n\nSKU: ${sku}\n\n✓ Google Sheets updated\n✓ Google Drive updated`;
  } catch (error) {
    throw new Error("Restore failed: " + error.message);
  }
}

function getArchiveFolder() { return DriveApp.getFolderById(getConfig().archive_folder_id); }
function getProductsFolder() { return DriveApp.getFolderById(getConfig().products_folder_id); }

function moveProductFolderBack(sku) {
  return withProductStateLock(() => moveProductFolderBetweenParents_(sku, getArchiveFolder(), getProductsFolder()));
}

function moveProductRowBack(sku) {
  return withProductStateLock(() => moveProductRowBackLocked_(sku));
}

function moveProductRowBackLocked_(sku) {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const config = getConfig();
  const productsSheet = spreadsheet.getSheetByName(config.products_sheet || "Products");
  const archiveSheet = spreadsheet.getSheetByName(config.archive_sheet || "Archive");
  const productData = productsSheet.getDataRange().getValues();
  const productColumns = getProductsColumnIndex(productData[0]);
  if (productData.slice(1).some(row => String(row[productColumns.sku]).trim() === String(sku).trim())) {
    throw new Error("Product is already active: " + sku);
  }
  const archiveData = archiveSheet.getDataRange().getValues();
  const archiveColumns = getProductsColumnIndex(archiveData[0]);
  for (let i = 1; i < archiveData.length; i += 1) {
    if (String(archiveData[i][archiveColumns.sku]).trim() === String(sku).trim()) {
      return moveProductRowBetweenSheets(spreadsheet, archiveSheet, productsSheet, i);
    }
  }
  throw new Error("Archived product not found: " + sku);
}

function testMoveProductFolderBack() { moveProductFolderBack("W0014"); }
function testMoveProductRowBack() { moveProductRowBack("W0014"); }
function testRestoreProduct() { restoreProduct("W0014"); }

if (typeof module !== "undefined" && module.exports) {
  module.exports = { restoreProduct, moveProductRowBack, moveProductFolderBack };
}
