function publishBoutique(showReport = true) {

  const operationId =
    Date.now().toString(36) + "-" +
    Math.random().toString(36).slice(2, 7);
  const startedAt = Date.now();
  let stage = "getProducts";

  const safeErrorMessage = (error) => {
    try {
      if (error && error.message) {
        return String(error.message);
      }
    } catch (_messageError) {
      return "Error message unavailable";
    }

    try {
      return String(error);
    } catch (_stringError) {
      return "Unknown error";
    }
  };

  const logDiagnostic = (result, errorMessage) => {
    try {
      Logger.log(
        "PREVIA catalog publication " +
        JSON.stringify({
          operationId: operationId,
          source: "manual-ui",
          stage: stage,
          result: result,
          durationMs: Date.now() - startedAt,
          error: errorMessage || ""
        })
      );
    } catch (_loggingError) {
      // Diagnostics must not affect publication behavior.
    }
  };

  const runPreflight = (nextStage, operation) => {
    stage = nextStage;
    try {
      return operation();
    } catch (error) {
      logDiagnostic("FAILED", safeErrorMessage(error));
      throw error;
    }
  };

  logDiagnostic("STARTED");

  stage = "getProducts";
  const products =
    runPreflight("getProducts", () => getProducts());

    stage = "getNewProducts";
    const newProducts =
    runPreflight(
      "getNewProducts",
      () => getNewProducts(products).length
    );

    stage = "PublishReport.reset";
    runPreflight("PublishReport.reset", () => PublishReport.reset());

    stage = "PublishReport.add.productCount";
    runPreflight(
      "PublishReport.add.productCount",
      () => PublishReport.add("Количество товаров: " + products.length)
    );

    stage = "PublishReport.add.separator";
    runPreflight(
      "PublishReport.add.separator",
      () => PublishReport.add("")
    );

  const hasNew = runPreflight(
    "hasNewProducts",
    () => hasNewProducts(products)
  );

  if (!hasNew) {

  try {
  stage = "publishDataJS";
  publishDataJS(products);

  stage = "PublishReport.add.dataJS";
  PublishReport.add("✓ Обновлён data.js");

  stage = "PublishReport.add.noNewProducts";
  PublishReport.add("✓ Новых товаров нет");

  stage = "PublishReport.add.publicationComplete";
  PublishReport.add("✓ Публикация завершена");

  stage = "PublishReport.show";
  PublishReport.show(
  "PREVIA CMS\n\nОтчёт публикации",
  showReport
);

  stage = "PublicationJournal.success";
  PublicationJournal.success(

  products.length,

  newProducts

);

  stage = "PublishReport.build";
  const result = PublishReport.build(
  "PREVIA CMS\n\nОтчёт публикации"
);

  stage = "complete";
  logDiagnostic("SUCCESS");

  return result;

  } catch (error) {
    logDiagnostic("FAILED", safeErrorMessage(error));
    throw error;
  }

}

  try {

    stage = "assignId";
    assignId(products);

    stage = "PublishReport.add.assignedIds";
    PublishReport.add("✓ Назначены ID");

    stage = "assignSku";
    assignSku(products);

    stage = "PublishReport.add.assignedSkus";
    PublishReport.add("✓ Назначены SKU");

    stage = "normalizeProducts";
    normalizeProducts(products);

    stage = "PublishReport.add.normalized";
    PublishReport.add("✓ Данные нормализованы");

    stage = "validateIncoming";
    validateIncoming(products);

    stage = "PublishReport.add.incomingValidated";
    PublishReport.add("✓ Проверены новые товары");

    stage = "validateProducts";
    validateProducts(products);

    stage = "PublishReport.add.productsValidated";
    PublishReport.add("✓ Проверка данных пройдена");

    stage = "prepareProductFolders";
    prepareProductFolders(products);

    stage = "PublishReport.add.productFoldersPrepared";
    PublishReport.add("✓ Подготовлены папки товаров");

    stage = "validateImages";
    validateImages(products);

    stage = "PublishReport.add.imagesValidated";
    PublishReport.add("✓ Проверены изображения");

    stage = "publishDataJS";
    publishDataJS(products);

    stage = "PublishReport.add.dataJS";
    PublishReport.add("✓ Обновлён data.js");

    stage = "writeGeneratedFields";
    writeGeneratedFields(products);

    stage = "PublishReport.add.generatedFieldsWritten";
    PublishReport.add("✓ Обновлена Google Sheets");

    stage = "cleanupIncoming";
    cleanupIncoming();

    stage = "PublishReport.add.incomingCleaned";
    PublishReport.add("✓ Очищена папка incoming");

    stage = "PublishReport.add.publicationComplete";
    PublishReport.add("✓ Публикация завершена");

    stage = "PublishReport.show";
    PublishReport.show(
  "PREVIA CMS\n\nОтчёт публикации",
  showReport
);

    stage = "PublicationJournal.success";
    PublicationJournal.success(

    products.length,

    newProducts

);

    stage = "PublishReport.build";
    const result = PublishReport.build(
  "PREVIA CMS\n\nОтчёт публикации"
);

    stage = "complete";
    logDiagnostic("SUCCESS");
    return result;

  }

    catch (error) {

  logDiagnostic("FAILED", safeErrorMessage(error));

  PublicationJournal.failure(

    products.length,

    newProducts,

    error

  );

  throw error;

}

}

function refreshMedia() {

  syncMedia();

}
