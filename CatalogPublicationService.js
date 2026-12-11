/**
 * ============================================================
 * PREVIA CMS
 * Catalog Publication Service
 *
 * Coalesces catalog publication requests and publishes the public
 * catalog outside the order transaction.
 * ============================================================
 */

const CATALOG_PUBLICATION_PENDING_PROPERTY = "PREVIA_CATALOG_PUBLICATION_PENDING";
const CATALOG_PUBLICATION_PENDING_VALUE = "1";
const CATALOG_PUBLICATION_WORKER_INTERVAL_MINUTES = 5;

function markCatalogPublicationPending() {
  try {
    PropertiesService
      .getScriptProperties()
      .setProperty(
        CATALOG_PUBLICATION_PENDING_PROPERTY,
        CATALOG_PUBLICATION_PENDING_VALUE
      );

    Logger.log("PREVIA catalog publication queued.");

    return {
      success: true,
      status: "pending"
    };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);

    Logger.log(
      "PREVIA catalog publication queue failed: " +
      message
    );

    return {
      success: false,
      code: "CATALOG_PUBLICATION_QUEUE_ERROR",
      message: message
    };
  }
}

function isCatalogPublicationPending() {
  return PropertiesService
    .getScriptProperties()
    .getProperty(CATALOG_PUBLICATION_PENDING_PROPERTY) === CATALOG_PUBLICATION_PENDING_VALUE;
}

function clearCatalogPublicationPending() {
  PropertiesService
    .getScriptProperties()
    .deleteProperty(CATALOG_PUBLICATION_PENDING_PROPERTY);
}

function catalogPublicationTreeEntry(tree, path) {
  if (!tree || !Array.isArray(tree.tree) || tree.truncated) {
    throw new Error("GitHub returned an invalid or truncated catalog tree.");
  }

  return tree.tree.find((entry) =>
    entry && entry.type === "blob" && entry.path === path
  ) || null;
}

function catalogPublicationParseManifest(content) {
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("Published media manifest is empty.");
  }

  let manifest;
  try {
    manifest = JSON.parse(content);
  } catch (_error) {
    throw new Error("Published media manifest contains invalid JSON.");
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Published media manifest must be a JSON object.");
  }

  Object.keys(manifest).forEach((sku) => {
    const files = manifest[sku];
    if (!sku || !Array.isArray(files)) {
      throw new Error("Published media manifest has an invalid SKU entry.");
    }

    files.forEach((file) => {
      if (!file || typeof file !== "object" || Array.isArray(file) ||
          typeof file.name !== "string" || !file.name.trim()) {
        throw new Error("Published media manifest has an invalid image entry for SKU " + sku + ".");
      }

      const name = file.name;
      const extensionMatch = /\.([^.]+)$/.exec(name);
      const extension = extensionMatch ? extensionMatch[1].toLowerCase() : "";
      if (name === "." || name === ".." || /[\\/\u0000-\u001f\u007f]/.test(name) ||
          ["jpg", "jpeg", "png", "webp"].indexOf(extension) < 0) {
        throw new Error("Published media manifest has an unsafe image filename for SKU " + sku + ".");
      }
    });
  });

  return manifest;
}

function catalogPublicationParseDataJS(content) {
  if (typeof content !== "string") {
    throw new Error("Published data.js is not text.");
  }

  const exchangePrefix = "const exchangeRate = ";
  const productsMarker = "const products = ";
  const separatorPattern = /\r?\n\r?\nconst products = /g;
  if (content.indexOf(exchangePrefix) !== 0) {
    throw new Error("Published data.js has an unexpected format.");
  }

  let separator;
  let exchangeRate;
  while ((separator = separatorPattern.exec(content)) !== null) {
    const exchangeStatement = content.slice(exchangePrefix.length, separator.index);
    if (!exchangeStatement.endsWith(";")) continue;
    try {
      exchangeRate = JSON.parse(exchangeStatement.slice(0, -1).trim());
      break;
    } catch (_error) {
      exchangeRate = undefined;
    }
  }

  if (typeof exchangeRate === "undefined") {
    throw new Error("Published data.js has an invalid exchange-rate value.");
  }

  const separatorEnd = separator.index + separator[0].length;
  const productsStatement = content.slice(separatorEnd);
  if (content.slice(separatorEnd - productsMarker.length, separatorEnd) !== productsMarker ||
      !productsStatement.trim().endsWith(";")) {
    throw new Error("Published data.js has an unexpected products section.");
  }

  let products;
  try {
    products = JSON.parse(productsStatement.trim().slice(0, -1).trim());
  } catch (_error) {
    throw new Error("Published data.js has invalid product JSON.");
  }

  if (!Array.isArray(products)) {
    throw new Error("Published data.js products must be an array.");
  }

  products.forEach((product) => {
    if (!product || typeof product !== "object" || Array.isArray(product) ||
        typeof product.sku !== "string" || !Array.isArray(product.images) ||
        product.images.some((image) => typeof image !== "string")) {
      throw new Error("Published data.js contains an invalid product entry.");
    }
  });

  return products;
}

function catalogPublicationEnsureNoLostMediaEntries(products, manifest, previousProducts) {
  if (!previousProducts) return;

  const previousBySku = Object.create(null);
  previousProducts.forEach((product) => {
    previousBySku[product.sku] = product;
  });

  products.forEach((product) => {
    const sku = product && typeof product.sku === "string" ? product.sku : "";
    const previous = previousBySku[sku];
    if (previous && previous.images.length > 0 &&
        !Object.prototype.hasOwnProperty.call(manifest, sku)) {
      throw new Error("Media manifest is missing a previously published SKU entry: " + sku + ".");
    }
  });
}

function catalogPublicationGetSnapshot() {
  const branch = getGitHubBranchSnapshot();
  if (!branch || !branch.commitSha || !branch.treeSha) {
    throw new Error("GitHub branch snapshot is incomplete.");
  }

  const tree = getGitHubTreeSnapshot(branch.treeSha);
  if (!tree || !Array.isArray(tree.tree) || tree.truncated) {
    throw new Error("GitHub returned an invalid or truncated catalog tree.");
  }

  const confirmedBranch = getGitHubBranchSnapshot();
  if (!confirmedBranch ||
      confirmedBranch.commitSha !== branch.commitSha ||
      confirmedBranch.treeSha !== branch.treeSha) {
    throw new Error("GitHub branch changed while reading the catalog snapshot.");
  }

  return { branch: branch, tree: tree };
}

function catalogPublicationSnapshotIsUnchanged(snapshot, dataBlobSha, manifestBlobSha) {
  const current = catalogPublicationGetSnapshot();
  if (current.branch.commitSha !== snapshot.branch.commitSha) return false;

  const currentDataEntry = catalogPublicationTreeEntry(current.tree, "data.js");
  const currentManifestEntry = catalogPublicationTreeEntry(
    current.tree,
    "media-manifest.json"
  );
  const currentManifestSha = currentManifestEntry ? currentManifestEntry.sha : null;

  return Boolean(
    currentDataEntry &&
    currentDataEntry.sha === dataBlobSha &&
    currentManifestSha === manifestBlobSha
  );
}

function catalogPublicationCommitIsAncestorOfHead(commitSha, headSha) {
  if (headSha === commitSha) return true;

  const comparison = mediaSyncGitHubRequest(
    "get",
    "/compare/" + commitSha + "..." + headSha
  );
  return Boolean(
    comparison &&
    comparison.status === "ahead" &&
    comparison.merge_base_commit &&
    comparison.merge_base_commit.sha === commitSha &&
    Number(comparison.ahead_by) > 0
  );
}

function catalogPublicationCommitIsOnCurrentBranch(commitSha, dataBlobSha) {
  const branch = getGitHubBranchSnapshot();
  if (!branch || !branch.commitSha) {
    throw new Error("GitHub did not return the current catalog branch head.");
  }
  if (!catalogPublicationCommitIsAncestorOfHead(commitSha, branch.commitSha)) {
    return false;
  }

  const snapshot = catalogPublicationGetSnapshot();
  if (snapshot.branch.commitSha !== branch.commitSha &&
      !catalogPublicationCommitIsAncestorOfHead(commitSha, snapshot.branch.commitSha)) {
    return false;
  }

  const dataEntry = catalogPublicationTreeEntry(snapshot.tree, "data.js");
  return Boolean(dataEntry && dataEntry.sha === dataBlobSha);
}

function catalogPublicationErrorMessage(error) {
  try {
    if (error && error.message) return String(error.message);
  } catch (_messageError) {
    return "Error message unavailable.";
  }
  try {
    return String(error);
  } catch (_stringError) {
    return "Unknown error.";
  }
}

function publishCatalogDataFromManifest(products) {
  const snapshot = catalogPublicationGetSnapshot();
  const manifestEntry = catalogPublicationTreeEntry(snapshot.tree, "media-manifest.json");
  const dataEntry = catalogPublicationTreeEntry(snapshot.tree, "data.js");
  const manifestBlobSha = manifestEntry ? manifestEntry.sha : null;

  const previousDataJS = dataEntry ? getGitHubBlobText(dataEntry.sha) : null;
  const previousProducts = dataEntry
    ? catalogPublicationParseDataJS(previousDataJS)
    : null;

  // A missing manifest is distinct from an empty or malformed file. It is
  // allowed only when no current SKU would lose previously published paths.
  const manifest = manifestEntry
    ? catalogPublicationParseManifest(getGitHubBlobText(manifestEntry.sha))
    : {};
  catalogPublicationEnsureNoLostMediaEntries(products, manifest, previousProducts);

  const file = generateDataJS(products, manifest);
  if (!file || file.fileName !== "data.js" || typeof file.content !== "string") {
    throw new Error("Catalog data generator returned an invalid data.js file.");
  }

  if (dataEntry && previousDataJS === file.content) {
    if (!catalogPublicationSnapshotIsUnchanged(
      snapshot,
      dataEntry.sha,
      manifestBlobSha
    )) {
      throw new Error("GitHub branch or catalog inputs changed before confirming unchanged data.");
    }
    return { published: true, unchanged: true };
  }

  const blob = createGitHubBlob(
    Utilities.newBlob(file.content, "application/javascript", "data.js").getBytes()
  );
  if (!blob || !blob.sha) {
    throw new Error("GitHub did not return a data.js blob SHA.");
  }

  const tree = createGitHubTree(snapshot.branch.treeSha, [{
    path: "data.js",
    mode: "100644",
    type: "blob",
    sha: blob.sha
  }]);
  if (!tree || !tree.sha) {
    throw new Error("GitHub did not return a catalog tree SHA.");
  }

  const commit = createGitHubCommit(
    "Publish catalog data.js",
    tree.sha,
    snapshot.branch.commitSha
  );
  if (!commit || !commit.sha) {
    throw new Error("GitHub did not return a catalog commit SHA.");
  }

  try {
    const update = updateGitHubBranchRef(commit.sha, snapshot.branch.commitSha);
    if (update && update.object && update.object.sha === commit.sha) {
      if (catalogPublicationCommitIsOnCurrentBranch(commit.sha, blob.sha)) {
        return { published: true, commitSha: commit.sha };
      }
      throw new Error("GitHub catalog branch no longer contains the published data.js.");
    }
  } catch (error) {
    // The ref request can be accepted while its response is lost. Confirm that
    // this commit, rather than a sibling with identical file contents, reached
    // the live branch or is an ancestor of its current head.
    try {
      if (catalogPublicationCommitIsOnCurrentBranch(commit.sha, blob.sha)) {
        return { published: true, commitSha: commit.sha, reconciled: true };
      }
    } catch (_verificationError) {
      // Keep the original update error; pending remains set for a later retry.
    }
    throw error;
  }

  if (catalogPublicationCommitIsOnCurrentBranch(commit.sha, blob.sha)) {
    return { published: true, commitSha: commit.sha, reconciled: true };
  }
  throw new Error("GitHub did not confirm the catalog branch update.");
}

function restoreCatalogPublicationPending() {
  try {
    PropertiesService
      .getScriptProperties()
      .setProperty(
        CATALOG_PUBLICATION_PENDING_PROPERTY,
        CATALOG_PUBLICATION_PENDING_VALUE
      );
    return true;
  } catch (_error) {
    return false;
  }
}

function processPendingCatalogPublication() {
  const lock = LockService.getScriptLock();
  let ownsLock = false;
  let branchPublicationConfirmed = false;

  try {
    lock.waitLock(10000);
    ownsLock = true;

    if (!isCatalogPublicationPending()) {
      Logger.log("PREVIA catalog publication worker: nothing pending.");
      return {
        success: true,
        skipped: true
      };
    }

    const products = getProducts();

    Logger.log(
      "PREVIA catalog publication worker started: products=" +
      products.length
    );

    const publication = publishCatalogDataFromManifest(products);
    branchPublicationConfirmed = true;

    try {
      clearCatalogPublicationPending();
    } catch (clearError) {
      const pendingRestored = restoreCatalogPublicationPending();
      const message = catalogPublicationErrorMessage(clearError);
      try {
        Logger.log(
          "PREVIA catalog publication was published, but pending clear failed; " +
          "pending restored=" + pendingRestored + ": " + message
        );
      } catch (_loggingError) {
        // Preserve the clear error result even if Logger is unavailable.
      }
      return {
        success: false,
        code: "CATALOG_PUBLICATION_PENDING_CLEAR_ERROR",
        retryable: true,
        published: true,
        pendingRestored: pendingRestored,
        message: "Catalog was published, but pending could not be cleared: " + message
      };
    }

    try {
      Logger.log("PREVIA catalog publication worker completed.");
    } catch (_loggingError) {
      // A logger failure after clearing pending must not report a failed publish.
    }

    return {
      success: true,
      products: products.length,
      unchanged: publication.unchanged === true
    };
  } catch (error) {
    const message = catalogPublicationErrorMessage(error);

    const pendingRestored = branchPublicationConfirmed
      ? restoreCatalogPublicationPending()
      : null;

    // Keep the pending flag so the next worker run retries publication.
    try {
      Logger.log(
        "PREVIA catalog publication worker failed: " +
        message
      );
    } catch (_loggingError) {
      // A logger failure must not replace the original publication failure.
    }

    return {
      success: false,
      code: branchPublicationConfirmed
        ? "CATALOG_PUBLICATION_PENDING_CLEAR_ERROR"
        : "CATALOG_PUBLICATION_ERROR",
      retryable: true,
      published: branchPublicationConfirmed,
      pendingRestored: pendingRestored,
      message: message
    };
  } finally {
    if (ownsLock) {
      lock.releaseLock();
    }
  }
}

function setupCatalogPublicationWorker() {
  ScriptApp.getProjectTriggers().forEach(trigger => {
    if (trigger.getHandlerFunction() === "processPendingCatalogPublication") {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger("processPendingCatalogPublication")
    .timeBased()
    .everyMinutes(CATALOG_PUBLICATION_WORKER_INTERVAL_MINUTES)
    .create();

  Logger.log(
    "PREVIA catalog publication worker scheduled every " +
    CATALOG_PUBLICATION_WORKER_INTERVAL_MINUTES +
    " minutes."
  );
}

function testCatalogPublicationQueue() {
  return markCatalogPublicationPending();
}

function testCatalogPublicationWorker() {
  return processPendingCatalogPublication();
}
