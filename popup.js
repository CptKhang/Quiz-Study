document.addEventListener("DOMContentLoaded", () => {
  const apiKeyInput = document.getElementById("apiKeyInput");
  const toggleKeyBtn = document.getElementById("toggleKeyBtn");
  const saveKeyBtn = document.getElementById("saveKeyBtn");
  const keyHint = document.getElementById("keyHint");
  const scanToggleBtn = document.getElementById("scanToggleBtn");
  const autoFillBtn = document.getElementById("autoFillBtn");
  const statusBadge = document.getElementById("statusBadge");
  const alertBox = document.getElementById("alertBox");
  const loadingBox = document.getElementById("loadingBox");
  const loadingText = document.getElementById("loadingText");
  const resultsList = document.getElementById("resultsList");
  const resultCount = document.getElementById("resultCount");
  const emptyState = document.getElementById("emptyState");
  const clearResultsBtn = document.getElementById("clearResultsBtn");

  let isScanning = false;
  let isBusy = false;
  let currentResults = [];

  // Khởi tạo dữ liệu đã lưu từ chrome.storage.local
  initPopup();

  async function initPopup() {
    try {
      const data = await chrome.storage.local.get([
        "geminiApiKey",
        "isScanActive",
        "lastResults"
      ]);

      if (data.geminiApiKey) {
        apiKeyInput.value = data.geminiApiKey;
      }

      isScanning = Boolean(data.isScanActive);
      updateScanButtonUI();

      if (Array.isArray(data.lastResults) && data.lastResults.length > 0) {
        renderResults(data.lastResults);
      }
    } catch (err) {
      showAlert("Không thể đọc dữ liệu đã lưu: " + err.message, "error");
    }
  }

  // Hiện/Ẩn API Key
  toggleKeyBtn.addEventListener("click", () => {
    const isPassword = apiKeyInput.type === "password";
    apiKeyInput.type = isPassword ? "text" : "password";
    toggleKeyBtn.textContent = isPassword ? "🙈" : "👁️";
  });

  // Lưu API Key
  saveKeyBtn.addEventListener("click", async () => {
    const key = apiKeyInput.value.trim();
    if (!key) {
      showAlert("Vui lòng nhập Gemini API Key trước khi lưu.", "error");
      return;
    }

    try {
      await chrome.storage.local.set({ geminiApiKey: key });
      hideAlert();
      keyHint.textContent = "Đã lưu API Key thành công!";
      keyHint.classList.add("success");
      setTimeout(() => {
        keyHint.textContent = "API Key được lưu cục bộ trên trình duyệt (chrome.storage.local).";
        keyHint.classList.remove("success");
      }, 2500);
    } catch (err) {
      showAlert("Lỗi khi lưu API Key: " + err.message, "error");
    }
  });

  // Bật / Tắt chế độ quét trang
  scanToggleBtn.addEventListener("click", async () => {
    if (isScanning) {
      await stopScanning();
    } else {
      await startScanning();
    }
  });

  // Tự điền đáp án vào các ô radio/checkbox trên trang web
  autoFillBtn.addEventListener("click", async () => {
    hideAlert();

    if (!currentResults || currentResults.length === 0) {
      showAlert("Chưa có kết quả phân tích để tự điền. Hãy nhấn Start trước.", "info");
      return;
    }

    const tab = await getActiveTab();
    if (!tab || !tab.id || !isSupportedUrl(tab.url)) {
      showAlert("Không thể tự điền đáp án trên trang hiện tại.", "error");
      return;
    }

    autoFillBtn.disabled = true;
    try {
      const response = await sendMessageToTab(tab.id, {
        action: "AUTO_FILL_ANSWERS",
        results: currentResults
      });

      if (!response || !response.success) {
        throw new Error(response?.error || "Không thể tự điền đáp án lên trang.");
      }

      const { filledCount, totalCount } = response;
      if (filledCount === 0) {
        showAlert(
          "Không tìm thấy ô chọn (radio/checkbox) phù hợp trên trang để tự điền.",
          "info"
        );
      } else if (filledCount < totalCount) {
        showAlert(
          `Đã tự động điền ${filledCount}/${totalCount} câu hỏi (các câu còn lại không có ô chọn radio/checkbox hoặc không khớp đáp án).`,
          "success"
        );
      } else {
        showAlert(
          `Đã tự động điền thành công toàn bộ ${filledCount}/${totalCount} câu hỏi trên trang!`,
          "success"
        );
      }
    } catch (err) {
      showAlert(err.message || "Lỗi khi tự điền đáp án.", "error");
    } finally {
      autoFillBtn.disabled = false;
    }
  });

  // Xóa danh sách kết quả
  clearResultsBtn.addEventListener("click", async () => {
    await chrome.storage.local.remove("lastResults");
    renderResults([]);
    hideAlert();
  });

  async function startScanning() {
    hideAlert();

    // Lưu tự động nếu người dùng vừa gõ API Key nhưng quên bấm nút Lưu
    const inputKey = apiKeyInput.value.trim();
    if (inputKey) {
      await chrome.storage.local.set({ geminiApiKey: inputKey });
    }

    const { geminiApiKey } = await chrome.storage.local.get("geminiApiKey");
    if (!geminiApiKey || !geminiApiKey.trim()) {
      showAlert(
        "Thiếu Gemini API Key. Vui lòng nhập API Key và nhấn Lưu trước khi bắt đầu quét.",
        "error"
      );
      apiKeyInput.focus();
      return;
    }

    const tab = await getActiveTab();
    if (!tab || !tab.id) {
      showAlert("Không tìm thấy tab đang hoạt động.", "error");
      return;
    }

    if (!isSupportedUrl(tab.url)) {
      showAlert(
        "Không thể quét trên trang hệ thống của trình duyệt (chrome://, edge://, Chrome Web Store...). Hãy mở một trang web hoặc file HTML mẫu.",
        "error"
      );
      return;
    }

    isScanning = true;
    isBusy = true;
    await chrome.storage.local.set({ isScanActive: true });
    updateScanButtonUI();
    showLoading("Đang quét câu hỏi trắc nghiệm trên trang...");

    try {
      // Gửi lệnh xuống content.js (tự động inject nếu trang chưa có content script)
      const scanResponse = await sendMessageToTab(tab.id, { action: "START_SCAN" });

      if (!isScanning) {
        return; // Người dùng đã bấm Stop trong lúc chờ
      }

      if (!scanResponse || !scanResponse.success) {
        throw new Error(
          scanResponse?.error || "Không thể đọc nội dung từ trang web hiện tại."
        );
      }

      const questions = scanResponse.questions || [];
      if (questions.length === 0) {
        isBusy = false;
        updateScanButtonUI();
        hideLoading();
        showAlert(
          "Chưa tìm thấy câu hỏi nào trên màn hình hiện tại. Chế độ theo dõi tự động & thanh nổi đã bật và sẽ tự quét khi có câu hỏi mới xuất hiện.",
          "info"
        );
        return;
      }

      showLoading(
        `Đã tìm thấy ${questions.length} câu hỏi. Đang gửi tới Gemini AI phân tích...`
      );

      // Gửi danh sách câu hỏi tới background.js để gọi Gemini API
      const analysisResponse = await chrome.runtime.sendMessage({
        action: "ANALYZE_QUESTIONS",
        questions
      });

      if (!isScanning) {
        return; // Người dùng đã bấm Stop trong lúc chờ AI trả lời
      }

      if (!analysisResponse || !analysisResponse.success) {
        throw new Error(
          analysisResponse?.error || "Có lỗi xảy ra khi phân tích câu hỏi."
        );
      }

      const results = analysisResponse.results || [];
      await chrome.storage.local.set({ lastResults: results });
      renderResults(results);

      // Đồng bộ kết quả lên thanh nổi (Floating Widget) ở trang web
      try {
        await chrome.tabs.sendMessage(tab.id, {
          action: "UPDATE_WIDGET_RESULTS",
          results
        });
      } catch (_) {
        // Bỏ qua nếu tab đã đổi trang
      }

      isBusy = false;
      hideLoading();
      updateScanButtonUI();
    } catch (err) {
      isBusy = false;
      hideLoading();
      updateScanButtonUI();
      showAlert(err.message || "Đã xảy ra lỗi không xác định.", "error");
      try {
        await chrome.tabs.sendMessage(tab.id, {
          action: "UPDATE_WIDGET_ERROR",
          error: err.message || "Lỗi khi phân tích."
        });
      } catch (_) {}
    }
  }

  async function stopScanning() {
    isScanning = false;
    isBusy = false;
    await chrome.storage.local.set({ isScanActive: false });
    hideLoading();
    hideAlert();
    updateScanButtonUI();

    // Hủy request AI nếu đang chạy
    try {
      await chrome.runtime.sendMessage({ action: "CANCEL_ANALYSIS" });
    } catch (_) {
      // Bỏ qua nếu service worker không có request đang chạy
    }

    // Tắt highlight trên trang hiện tại
    try {
      const tab = await getActiveTab();
      if (tab && tab.id && isSupportedUrl(tab.url)) {
        await chrome.tabs.sendMessage(tab.id, { action: "STOP_SCAN" });
      }
    } catch (_) {
      // Bỏ qua nếu tab không có content script
    }
  }

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  }

  function isSupportedUrl(url) {
    if (!url) return false;
    const blockedPrefixes = [
      "chrome://",
      "chrome-extension://",
      "edge://",
      "about:",
      "https://chrome.google.com/webstore",
      "https://chromewebstore.google.com"
    ];
    return !blockedPrefixes.some((prefix) => url.startsWith(prefix));
  }

  async function sendMessageToTab(tabId, message) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
      // Nếu content.js chưa được inject (tab mở trước khi cài extension), tự động inject lại
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content.js"]
        });
        return await chrome.tabs.sendMessage(tabId, message);
      } catch (injectErr) {
        throw new Error(
          "Không thể kết nối tới trang web. Nếu đang mở file HTML cục bộ (file://), hãy bật quyền 'Cho phép truy cập vào các URL tệp' trong chrome://extensions."
        );
      }
    }
  }

  function updateScanButtonUI() {
    if (isScanning) {
      scanToggleBtn.textContent = "Tắt chế độ quét trang (Stop)";
      scanToggleBtn.classList.remove("btn-primary");
      scanToggleBtn.classList.add("btn-danger");

      if (isBusy) {
        statusBadge.textContent = "Đang xử lý...";
        statusBadge.className = "badge badge-loading";
      } else {
        statusBadge.textContent = "Đang bật";
        statusBadge.className = "badge badge-active";
      }
    } else {
      scanToggleBtn.textContent = "Bật chế độ quét trang (Start)";
      scanToggleBtn.classList.remove("btn-danger");
      scanToggleBtn.classList.add("btn-primary");
      statusBadge.textContent = "Đang tắt";
      statusBadge.className = "badge badge-idle";
    }
  }

  function showLoading(text) {
    loadingText.textContent = text;
    loadingBox.classList.remove("hidden");
  }

  function hideLoading() {
    loadingBox.classList.add("hidden");
  }

  function showAlert(message, type = "error") {
    alertBox.textContent = message;
    alertBox.className = `alert alert-${type}`;
  }

  function hideAlert() {
    alertBox.className = "alert hidden";
    alertBox.textContent = "";
  }

  function renderResults(results) {
    currentResults = Array.isArray(results) ? results : [];
    resultsList.innerHTML = "";
    resultCount.textContent = `(${currentResults.length})`;

    if (currentResults.length === 0) {
      emptyState.classList.remove("hidden");
      clearResultsBtn.classList.add("hidden");
      autoFillBtn.classList.add("hidden");
      return;
    }

    emptyState.classList.add("hidden");
    clearResultsBtn.classList.remove("hidden");
    autoFillBtn.classList.remove("hidden");

    currentResults.forEach((item, index) => {
      const card = document.createElement("article");
      card.className = "result-item";

      const qEl = document.createElement("div");
      qEl.className = "result-question";
      qEl.textContent = `Câu ${item.id || index + 1}: ${item.question || ""}`;

      const ansEl = document.createElement("div");
      ansEl.className = "result-answer";
      ansEl.textContent = `Đáp án gợi ý: ${item.correctAnswer || "Chưa xác định"}`;

      const expEl = document.createElement("div");
      expEl.className = "result-explanation";
      const strong = document.createElement("strong");
      strong.textContent = "Giải thích: ";
      expEl.appendChild(strong);
      expEl.appendChild(
        document.createTextNode(item.explanation || "Không có giải thích.")
      );

      card.appendChild(qEl);
      card.appendChild(ansEl);
      card.appendChild(expEl);
      resultsList.appendChild(card);
    });
  }
});
