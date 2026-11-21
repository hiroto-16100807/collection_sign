(() => {
  "use strict";

  const get = (id) => document.getElementById(id);
  const cards = get("cards");
  const cardTemplate = get("card-template");
  const categoryFilter = get("category-filter");
  const stateButtons = [...document.querySelectorAll("[data-filter]")];
  const dialog = get("photo-dialog");
  const dialogError = get("dialog-error");
  const cropFrame = get("crop-frame");
  const cropImage = get("crop-image");
  const zoomControl = get("zoom");
  const cameraInput = get("camera-input");
  const galleryInput = get("gallery-input");
  const csvInput = get("csv-input");

  const outputSize = 512;
  const sourceLimit = 1600;
  const maxZoom = 6;
  const storeName = "photos";

  let items = [];
  let db;
  let photos = new Map();
  const photoUrls = new Map();
  let stateFilter = "all";
  let activeItem;
  let crop;
  let working = false;
  let loadSequence = 0;
  const pointers = new Map();

  function parseCatalog(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    text = text.replace(/^\uFEFF/, "");
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (quoted) {
        if (char !== '"') {
          field += char;
        } else if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else if (char === '"' && field === "") {
        quoted = true;
      } else if (char === ",") {
        row.push(field);
        field = "";
      } else if (char === "\n" || char === "\r") {
        rows.push([...row, field]);
        row = [];
        field = "";
        if (char === "\r" && text[i + 1] === "\n") i += 1;
      } else {
        field += char;
      }
    }
    if (quoted) throw new Error("CSVに閉じていない引用符があります。");
    if (row.length || field) rows.push([...row, field]);

    const columns = ["id", "category", "name", "image_path"];
    const header = rows.shift() ?? [];
    const indices = columns.map((column) => header.indexOf(column));
    if (indices.includes(-1)) {
      throw new Error("CSVに id、category、name、image_path の列が必要です。");
    }

    const ids = new Set();
    const keys = new Set();
    const catalog = rows.filter((values) => values.some((value) => value.trim())).map((values, index) => {
      const [id, category, name, imagePath] = indices.map((column) => values[column]?.trim() ?? "");
      if (!id || !category || !name || !imagePath.startsWith("icons/") ||
          imagePath.includes("\\") || /[?#\u0000-\u001f]/.test(imagePath) ||
          imagePath.split("/").some((part) => !part || part === "." || part === ".." || /%2e|%2f|%5c/i.test(part))) {
        throw new Error("CSVのデータ行 " + (index + 1) + " を確認してください。画像パスは icons/ 内を指定します。");
      }
      const key = JSON.stringify([category, name, imagePath]);
      if (ids.has(id) || keys.has(key)) throw new Error("CSVのデータ行 " + (index + 1) + " が重複しています。");
      ids.add(id);
      keys.add(key);
      return { id, key, category, name, imagePath };
    });
    if (!catalog.length) throw new Error("CSVに標識がありません。");
    return catalog;
  }

  async function readCatalog() {
    if (location.protocol !== "file:") {
      try {
        const response = await fetch("items.csv", { cache: "no-store" });
        if (!response.ok) throw new Error("items.csv の読み込みに失敗しました。");
        return { data: parseCatalog(await response.text()), source: "データ元　items.csv" };
      } catch {
        setNotice("items.csv を読み込めなかったため、同梱のデータを表示します。");
      }
    }
    return { data: parseCatalog(window.collectionCsvSnapshot ?? ""), source: "データ元　同梱の items.csv" };
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB が利用できません。"));
        return;
      }
      const request = indexedDB.open("road-sign-collection", 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: "key" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("保存先が別のタブで使用されています。"));
    });
  }

  function photoTransaction(mode, operation) {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = operation(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  }

  function setNotice(message) {
    const notice = get("notice");
    notice.textContent = message;
    notice.hidden = !message;
  }

  function setDialogError(message) {
    dialogError.textContent = message;
    dialogError.hidden = !message;
  }

  function setCatalog(catalog, source) {
    items = catalog;
    const previous = categoryFilter.value;
    categoryFilter.replaceChildren(new Option("すべての種類", ""));
    for (const category of new Set(items.map((item) => item.category))) {
      categoryFilter.add(new Option(category, category));
    }
    categoryFilter.value = [...categoryFilter.options].some((option) => option.value === previous) ? previous : "";
    get("data-source").textContent = source;
    render();
  }

  function percent(count, total) {
    return (total ? 100 * count / total : 0) + "%";
  }

  function photoURL(key) {
    if (!photoUrls.has(key)) {
      photoUrls.set(key, URL.createObjectURL(photos.get(key).photo));
    }
    return photoUrls.get(key);
  }

  function invalidatePhotoURL(key) {
    if (photoUrls.has(key)) URL.revokeObjectURL(photoUrls.get(key));
    photoUrls.delete(key);
  }

  function makeTile(category, count, active) {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "category-tile";
    tile.setAttribute("aria-pressed", String(active));

    const mark = document.createElement("span");
    mark.className = "category-mark";
    mark.dataset.category = category;
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = category.slice(0, 1);

    const label = document.createElement("span");
    label.className = "category-name";
    label.textContent = category;

    const amount = document.createElement("span");
    amount.className = "category-count";
    const done = document.createElement("strong");
    done.textContent = count.done;
    amount.append(done, " / " + count.total);

    const meter = document.createElement("span");
    meter.className = "category-meter";
    meter.setAttribute("aria-hidden", "true");
    meter.style.setProperty("--progress", percent(count.done, count.total));
    meter.append(document.createElement("span"));

    tile.append(mark, label, amount, meter);
    tile.addEventListener("click", () => {
      categoryFilter.value = active ? "" : category;
      render();
      const nextTile = [...get("categories").children].find((child) => child.dataset.category === category);
      nextTile?.focus({ preventScroll: true });
    });
    tile.dataset.category = category;
    return tile;
  }

  function render() {
    const category = categoryFilter.value;
    const stats = new Map();
    let totalDone = 0;
    const visible = [];
    for (const item of items) {
      const done = photos.has(item.key);
      if (!stats.has(item.category)) stats.set(item.category, { done: 0, total: 0 });
      const count = stats.get(item.category);
      count.total += 1;
      if (done) {
        count.done += 1;
        totalDone += 1;
      }
      if ((!category || item.category === category) &&
          (stateFilter === "all" || (stateFilter === "done" ? done : !done))) {
        visible.push({ item, done });
      }
    }

    get("total-done").textContent = totalDone;
    get("total-signs").textContent = items.length;
    get("progress-ring").style.setProperty("--progress", percent(totalDone, items.length));
    get("categories").replaceChildren(...[...stats].map(([name, count]) => makeTile(name, count, name === category)));

    const scope = stats.get(category) ?? { done: totalDone, total: items.length };
    get("result").textContent = (category || "全体") + "　完了 " + scope.done + " / " + scope.total + "　・　表示 " + visible.length + "件";
    get("empty").hidden = !items.length || visible.length !== 0;

    const fragment = document.createDocumentFragment();
    for (const { item, done } of visible) {
      const card = cardTemplate.content.firstElementChild.cloneNode(true);
      card.dataset.done = String(done);
      card.dataset.key = item.key;
      const image = card.querySelector("img");
      if (done && item.key === activeItem?.key) image.loading = "eager";
      image.src = done ? photoURL(item.key) : item.imagePath;
      card.querySelector(".card-status").textContent = done ? "✓ 完了" : "未達成";
      card.querySelector(".card-category").textContent = item.category;
      card.querySelector(".card-name").textContent = item.name;
      card.addEventListener("click", () => openPhotoMenu(item));
      fragment.append(card);
    }
    cards.replaceChildren(fragment);
    cards.setAttribute("aria-busy", "false");
  }

  function setStateFilter(filter) {
    stateFilter = filter;
    for (const button of stateButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
    }
    render();
  }

  function panel(name) {
    for (const id of ["menu", "crop", "delete"]) {
      get(id + "-panel").hidden = name !== id;
    }
    if (name === "crop") drawCrop();
  }

  function openPhotoMenu(item) {
    activeItem = item;
    const done = photos.has(item.key);
    get("photo-title").textContent = item.name;
    get("photo-category").textContent = item.category;
    get("sample-image").src = item.imagePath;
    get("registered-preview").hidden = !done;
    get("recrop-button").hidden = !done;
    get("delete-button").hidden = !done;
    if (done) {
      get("registered-image").src = photoURL(item.key);
    } else {
      get("registered-image").removeAttribute("src");
    }
    get("camera-button").disabled = !db;
    get("gallery-button").disabled = !db;
    get("camera-button").textContent = done ? "カメラで撮り直す" : "カメラで撮る";
    get("gallery-button").textContent = done ? "別の写真に変更" : "写真を選ぶ";
    setDialogError(db ? "" : "このブラウザでは写真の保存先を利用できません。");
    panel("menu");
    dialog.returnValue = "";
    dialog.showModal();
    (db ? get("camera-button") : get("close-dialog")).focus();
  }

  function releaseCrop() {
    if (crop) URL.revokeObjectURL(crop.url);
    crop = undefined;
    cropImage.removeAttribute("src");
    pointers.clear();
  }

  function backToMenu() {
    loadSequence += 1;
    releaseCrop();
    setDialogError("");
    panel("menu");
    get("camera-button").focus();
  }

  function encodeJpeg(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("画像の変換に失敗しました。"));
      }, "image/jpeg", quality);
    });
  }

  async function loadImage(url) {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("画像の大きさを取得できません。");
    return image;
  }

  function makeCanvas(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("画像を変換できません。");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingQuality = "high";
    return { canvas, context };
  }

  async function prepareSource(file) {
    const originalUrl = URL.createObjectURL(file);
    try {
      const image = await loadImage(originalUrl);
      const ratio = Math.min(1, sourceLimit / Math.max(image.naturalWidth, image.naturalHeight));
      const width = Math.max(1, Math.round(image.naturalWidth * ratio));
      const height = Math.max(1, Math.round(image.naturalHeight * ratio));
      const { canvas, context } = makeCanvas(width, height);
      context.drawImage(image, 0, 0, width, height);
      return await encodeJpeg(canvas, 0.86);
    } finally {
      URL.revokeObjectURL(originalUrl);
    }
  }

  async function startCrop(blob, storedPosition, fromPicker = false) {
    if (!activeItem || !db || working) return;
    const sequence = ++loadSequence;
    setDialogError("");
    let url;
    try {
      const source = fromPicker ? await prepareSource(blob) : blob;
      url = URL.createObjectURL(source);
      const image = await loadImage(url);
      if (sequence !== loadSequence || !dialog.open) return;
      releaseCrop();
      crop = {
        source, url, image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        zoom: storedPosition?.zoom ?? 1,
        x: storedPosition?.x ?? image.naturalWidth / 2,
        y: storedPosition?.y ?? image.naturalHeight / 2
      };
      url = undefined;
      cropImage.src = crop.url;
      panel("crop");
      cropFrame.focus({ preventScroll: true });
    } catch {
      if (sequence === loadSequence && dialog.open) {
        setDialogError("写真を開けませんでした。端末で表示できる別の写真を選んでください。");
      }
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function cropSide() {
    return Math.min(crop.width, crop.height) / crop.zoom;
  }

  function drawCrop() {
    if (!crop || get("crop-panel").hidden) return;
    const size = cropSide();
    const half = size / 2;
    crop.x = clamp(crop.x, half, crop.width - half);
    crop.y = clamp(crop.y, half, crop.height - half);
    const viewport = cropFrame.clientWidth;
    const scale = viewport / size;
    cropImage.style.width = crop.width * scale + "px";
    cropImage.style.height = crop.height * scale + "px";
    cropImage.style.transform = "translate(" + (viewport / 2 - crop.x * scale) + "px," + (viewport / 2 - crop.y * scale) + "px)";
    zoomControl.value = crop.zoom;
    get("zoom-value").textContent = crop.zoom.toFixed(2) + "×";
  }

  function nudge(x, y) {
    if (!crop) return;
    const step = cropSide() * 0.045;
    crop.x -= x * step;
    crop.y -= y * step;
    drawCrop();
  }

  function changeZoom(nextZoom, beforeX = 0, beforeY = 0, afterX = beforeX, afterY = beforeY) {
    const before = cropSide();
    crop.zoom = clamp(nextZoom, 1, maxZoom);
    const after = cropSide();
    const width = cropFrame.clientWidth;
    crop.x += (before * beforeX - after * afterX) / width;
    crop.y += (before * beforeY - after * afterY) / width;
    drawCrop();
  }

  function pinchPoints() {
    const [a, b] = pointers.values();
    const frame = cropFrame.getBoundingClientRect();
    return {
      distance: Math.hypot(a.x - b.x, a.y - b.y),
      x: (a.x + b.x) / 2 - frame.left - frame.width / 2,
      y: (a.y + b.y) / 2 - frame.top - frame.height / 2
    };
  }

  cropFrame.addEventListener("pointerdown", (event) => {
    if (!crop || event.button !== 0 || pointers.size >= 2) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    cropFrame.setPointerCapture(event.pointerId);
  });
  cropFrame.addEventListener("pointermove", (event) => {
    if (!crop || !pointers.has(event.pointerId)) return;
    const beforePoint = pointers.get(event.pointerId);
    const beforePinch = pointers.size === 2 ? pinchPoints() : null;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (beforePinch) {
      const after = pinchPoints();
      if (beforePinch.distance > 0) {
        changeZoom(crop.zoom * after.distance / beforePinch.distance, beforePinch.x, beforePinch.y, after.x, after.y);
      }
    } else {
      const scale = cropSide() / cropFrame.clientWidth;
      crop.x -= (event.clientX - beforePoint.x) * scale;
      crop.y -= (event.clientY - beforePoint.y) * scale;
      drawCrop();
    }
  });
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
    cropFrame.addEventListener(eventName, (event) => pointers.delete(event.pointerId));
  }
  cropFrame.addEventListener("keydown", (event) => {
    const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (!directions[event.key]) return;
    event.preventDefault();
    nudge(...directions[event.key]);
  });
  zoomControl.addEventListener("input", () => {
    if (crop) changeZoom(Number(zoomControl.value));
  });
  for (const button of document.querySelectorAll(".nudge button")) {
    button.addEventListener("click", () => nudge(Number(button.dataset.x), Number(button.dataset.y)));
  }
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(drawCrop);
    observer.observe(cropFrame);
  } else {
    window.addEventListener("resize", drawCrop);
  }

  function setWorking(value) {
    working = value;
    for (const id of ["save-photo", "confirm-delete", "close-dialog", "crop-back", "delete-back"]) {
      get(id).disabled = value;
    }
  }

  async function savePhoto() {
    if (!crop || !activeItem || working) return;
    setWorking(true);
    setDialogError("");
    try {
      const key = activeItem.key;
      const { image, source, x, y, zoom } = crop;
      const { canvas, context } = makeCanvas(outputSize, outputSize);
      const side = cropSide();
      context.drawImage(image, x - side / 2, y - side / 2, side, side, 0, 0, outputSize, outputSize);
      const photo = await encodeJpeg(canvas, 0.82);
      const record = { key, photo, source, position: { x, y, zoom } };
      await photoTransaction("readwrite", (store) => store.put(record));
      invalidatePhotoURL(key);
      photos.set(key, record);
      if (stateFilter === "todo") setStateFilter("all");
      else render();
      dialog.close("saved");
    } catch {
      setDialogError("写真を保存できませんでした。端末の空き容量とブラウザの保存設定を確認してください。");
    } finally {
      setWorking(false);
    }
  }

  async function deletePhoto() {
    if (!activeItem || working) return;
    setWorking(true);
    setDialogError("");
    try {
      const key = activeItem.key;
      await photoTransaction("readwrite", (store) => store.delete(key));
      invalidatePhotoURL(key);
      photos.delete(key);
      render();
      dialog.close();
    } catch {
      setDialogError("写真を削除できませんでした。もう一度お試しください。");
    } finally {
      setWorking(false);
    }
  }

  get("close-dialog").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => {
    if (working) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    const key = activeItem?.key;
    activeItem = undefined;
    loadSequence += 1;
    releaseCrop();
    get("registered-image").removeAttribute("src");
    const card = [...cards.children].find((button) => button.dataset.key === key);
    (card ?? get("collection-heading")).focus({ preventScroll: true });
    if (dialog.returnValue === "saved") card?.scrollIntoView({ block: "nearest" });
  });
  for (const [id, input] of [["camera-button", cameraInput], ["gallery-button", galleryInput]]) {
    get(id).addEventListener("click", () => {
      input.value = "";
      input.click();
    });
    input.addEventListener("change", () => {
      if (input.files[0]) startCrop(input.files[0], undefined, true);
    });
  }
  get("recrop-button").addEventListener("click", () => {
    const record = photos.get(activeItem?.key);
    if (record) startCrop(record.source ?? record.photo, record.position);
  });
  get("delete-button").addEventListener("click", () => {
    loadSequence += 1;
    setDialogError("");
    panel("delete");
    get("delete-back").focus();
  });
  get("crop-back").addEventListener("click", backToMenu);
  get("delete-back").addEventListener("click", backToMenu);
  get("save-photo").addEventListener("click", savePhoto);
  get("confirm-delete").addEventListener("click", deletePhoto);

  categoryFilter.addEventListener("change", render);
  for (const button of stateButtons) {
    button.addEventListener("click", () => setStateFilter(button.dataset.filter));
  }
  get("import-button").addEventListener("click", () => {
    csvInput.value = "";
    csvInput.click();
  });
  csvInput.addEventListener("change", async () => {
    const file = csvInput.files[0];
    if (!file) return;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      setCatalog(parseCatalog(text), "データ元　選択した " + file.name);
      setNotice("");
    } catch (error) {
      setNotice("CSVを読み込めませんでした。 " + error.message);
    }
  });

  async function initialize() {
    const storageState = get("storage-state");
    try {
      const database = await openDatabase();
      db = database;
      const records = await photoTransaction("readonly", (store) => store.getAll());
      photos = new Map(records.map((record) => [record.key, record]));
      storageState.textContent = "この端末に保存";
      storageState.dataset.state = "ready";
    } catch {
      db?.close();
      db = undefined;
      storageState.textContent = "保存先を利用できません";
      storageState.dataset.state = "error";
    }
    try {
      const { data, source } = await readCatalog();
      setCatalog(data, source);
    } catch {
      cards.setAttribute("aria-busy", "false");
      get("result").textContent = "標識データを読み込めませんでした。";
      setNotice("ページ下部の「CSVを選択」から UTF-8 の items.csv を開いてください。");
    }
  }

  initialize();
})();
