(() => {
  // Tránh đăng ký trùng listener nếu script được inject lại bằng chrome.scripting
  if (window.__quizStudyAssistantInitialized) {
    return;
  }
  window.__quizStudyAssistantInitialized = true;

  const HIGHLIGHT_ATTR = "data-qsa-highlighted";
  const WIDGET_HOST_ID = "qsa-floating-widget-host";

  // Lưu tham chiếu DOM của các câu hỏi vừa quét để phục vụ tính năng tự điền đáp án
  let extractedQuestionRefs = [];
  let isWatchActive = false;
  let activeScanMode = "standard"; // "standard" | "kahoot"
  let autoSelectEnabled = false;
  let domObserver = null;
  let mutationDebounceTimer = null;
  let kahootPollTimer = null;
  let lastScannedSignature = "";
  let currentWidgetResults = [];
  let isAnalyzingInContent = false;
  let isWidgetCollapsed = false;
  let widgetHost = null;
  let widgetShadow = null;
  // Cache kết quả theo nội dung câu hỏi đã chuẩn hóa để chuyển qua lại câu cũ không tốn API
  const resultCache = new Map();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.action) return;

    if (message.action === "START_SCAN") {
      try {
        clearHighlights();
        isWatchActive = true;
        activeScanMode = message.mode === "kahoot" ? "kahoot" : "standard";
        mountFloatingWidget();
        updateWidgetModeUI();
        const questions = extractMultipleChoiceQuestions(activeScanMode);
        lastScannedSignature = computeQuestionsSignature(questions);
        startMutationWatcher();

        if (questions.length > 0) {
          // Đánh dấu đang chờ popup.js gọi AI để MutationObserver không bắn trùng request thứ 2
          isAnalyzingInContent = true;
          setWidgetStatus(
            `Đang phân tích ${questions.length} câu hỏi...`,
            "loading"
          );
        } else {
          isAnalyzingInContent = false;
          setWidgetStatus("Chưa thấy câu hỏi nào. Đang theo dõi trang...", "idle");
        }

        sendResponse({ success: true, questions });
      } catch (err) {
        isAnalyzingInContent = false;
        sendResponse({
          success: false,
          error: "Lỗi khi quét nội dung trang: " + err.message
        });
      }
      return true;
    }

    if (message.action === "UPDATE_WIDGET_RESULTS") {
      isAnalyzingInContent = false;
      const results = Array.isArray(message.results) ? message.results : [];
      cacheResults(results);
      currentWidgetResults = results;
      if (isWatchActive) {
        mountFloatingWidget();
        renderWidgetResults(results);
        if (autoSelectEnabled && results.length > 0) {
          const stats = autoFillAnswersOnPage(results);
          setWidgetStatus(
            stats.filledCount > 0
              ? `Đã phân tích & tự chọn ${stats.filledCount}/${results.length} câu`
              : `Đã phân tích ${results.length} câu hỏi`,
            "active"
          );
        } else {
          setWidgetStatus(`Đã phân tích ${results.length} câu hỏi`, "active");
        }
      }
      sendResponse({ success: true });
      return true;
    }

    if (message.action === "UPDATE_WIDGET_ERROR") {
      isAnalyzingInContent = false;
      if (isWatchActive) {
        mountFloatingWidget();
        setWidgetStatus(message.error || "Có lỗi khi phân tích.", "error");
      }
      sendResponse({ success: true });
      return true;
    }

    if (message.action === "STOP_SCAN") {
      stopWatchMode(false);
      sendResponse({ success: true });
      return true;
    }

    if (message.action === "AUTO_FILL_ANSWERS") {
      try {
        const stats = autoFillAnswersOnPage(message.results || currentWidgetResults);
        sendResponse({ success: true, ...stats });
      } catch (err) {
        sendResponse({
          success: false,
          error: "Lỗi khi tự điền đáp án: " + err.message
        });
      }
      return true;
    }
  });

  // Tự động kích hoạt lại chế độ theo dõi khi người dùng chuyển sang trang mới (URL mới) trong lúc đang bật Start
  initAutoWatchOnLoad();

  async function initAutoWatchOnLoad() {
    try {
      const { isScanActive, scanMode, autoSelectEnabled: savedAutoSelect, geminiApiKey } =
        await chrome.storage.local.get([
          "isScanActive",
          "scanMode",
          "autoSelectEnabled",
          "geminiApiKey"
        ]);
      autoSelectEnabled = Boolean(savedAutoSelect);
      if (isScanActive && geminiApiKey && geminiApiKey.trim()) {
        isWatchActive = true;
        activeScanMode = scanMode === "kahoot" ? "kahoot" : "standard";
        mountFloatingWidget();
        updateWidgetModeUI();
        startMutationWatcher();
        // Đợi ngắn cho trang render xong (hữu ích với SPA) rồi quét trang mới
        setTimeout(() => {
          if (isWatchActive) {
            scanAndAnalyzeCurrentPage(false);
          }
        }, activeScanMode === "kahoot" ? 350 : 600);
      }
    } catch (_) {
      // Bỏ qua nếu không đọc được storage
    }
  }

  // Đồng bộ tức thì khi người dùng bật/tắt tùy chọn Tự động chọn đáp án trong Popup
  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "local" && changes.autoSelectEnabled) {
        autoSelectEnabled = Boolean(changes.autoSelectEnabled.newValue);
      }
    });
  } catch (_) {}

  /**
   * Làm sạch văn bản: loại bỏ HTML tags thừa, ký tự điều khiển và khoảng trắng dư.
   */
  function cleanText(raw) {
    if (!raw) return "";
    return String(raw)
      .replace(/<[^>]*>/g, " ")
      .replace(/\u00A0/g, " ")
      .replace(/[\t\r]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .replace(/[ ]{2,}/g, " ")
      .trim();
  }

  /**
   * Kiểm tra phần tử có đang hiển thị trên trang không.
   */
  function isVisible(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  /**
   * Chuẩn hóa chuỗi để kiểm tra trùng lặp câu hỏi.
   */
  function normalizeForDedupe(text) {
    return cleanText(text)
      .toLowerCase()
      .replace(/^(câu|cau|question|bài|bai)\s*\d+\s*[:.)-]?\s*/i, "")
      .replace(/^\d+\s*[:.)-]\s*/, "")
      .replace(/[^a-z0-9àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]+/gi, " ")
      .trim();
  }

  function highlightElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    if (el === document.body || el === document.documentElement) return;
    el.setAttribute(HIGHLIGHT_ATTR, "true");
    el.style.outline = "2px dashed #2563eb";
    el.style.outlineOffset = "4px";
    el.style.borderRadius = "6px";
  }

  function clearHighlights() {
    document.querySelectorAll(`[${HIGHLIGHT_ATTR}="true"]`).forEach((el) => {
      el.removeAttribute(HIGHLIGHT_ATTR);
      el.style.outline = "";
      el.style.outlineOffset = "";
    });
  }

  function extractImagesFromContainer(containerEl) {
    if (!containerEl || containerEl === document.body) return [];
    const imgs = Array.from(containerEl.querySelectorAll("img")).filter((img) => {
      if (!isVisible(img) || img.closest(`#${WIDGET_HOST_ID}`)) return false;
      const rect = img.getBoundingClientRect();
      // Bỏ qua icon rất nhỏ (ví dụ icon check/bullet < 40px)
      return rect.width >= 40 && rect.height >= 40;
    });

    const extracted = [];
    // Giới hạn tối đa 2 ảnh mỗi câu hỏi để tối ưu tốc độ và dung lượng
    for (const img of imgs.slice(0, 2)) {
      const src = img.currentSrc || img.src || "";
      if (!src) continue;

      // Trường hợp ảnh đã là data URL (base64) thuộc định dạng Gemini hỗ trợ trực tiếp
      const dataUrlMatch = src.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/i);
      if (dataUrlMatch) {
        extracted.push({
          mimeType: dataUrlMatch[1].toLowerCase() === "image/jpg" ? "image/jpeg" : dataUrlMatch[1].toLowerCase(),
          base64: dataUrlMatch[2],
          src
        });
        continue;
      }

      // Thử vẽ sang canvas thu nhỏ (tối đa 1024px) để gửi trực tiếp (hoạt động với ảnh cùng nguồn & file://)
      let base64Data = null;
      try {
        if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
          const maxDim = 1024;
          const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
          const w = Math.max(1, Math.round(img.naturalWidth * scale));
          const h = Math.max(1, Math.round(img.naturalHeight * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          const jpegUrl = canvas.toDataURL("image/jpeg", 0.85);
          const match = jpegUrl.match(/^data:(image\/jpeg);base64,(.+)$/);
          if (match) {
            base64Data = { mimeType: match[1], base64: match[2], src };
          }
        }
      } catch (_) {
        // Ảnh khác domain (CORS tainted canvas) -> fallback gửi URL để background.js tải
      }

      if (base64Data) {
        extracted.push(base64Data);
      } else if (/^https?:\/\//i.test(src)) {
        extracted.push({ url: src, src });
      }
    }

    return extracted;
  }

  /**
   * Trích xuất danh sách câu hỏi trắc nghiệm từ DOM bằng 3 chiến lược kết hợp:
   * 1) Dựa trên thẻ input[type="radio"] và input[type="checkbox"]
   * 2) Dựa trên nhóm nút bấm / thẻ chọn (<button>, role="radio")
   * 3) Dựa trên cấu trúc văn bản câu hỏi + các lựa chọn A, B, C, D...
   * Tự động đính kèm hình ảnh (<img>) nếu câu hỏi có chứa ảnh minh họa hoặc đề bài dạng ảnh.
   */
  function extractMultipleChoiceQuestions(mode = activeScanMode) {
    const results = [];
    const seenKeys = new Set();
    extractedQuestionRefs = [];

    const addQuestion = (questionText, options, containerEl, inputRefs = []) => {
      let cleanedQuestion = cleanText(questionText)
        .replace(/^(câu|question)\s*\d+\s*[:.)-]\s*/i, "")
        .replace(/^\d+\s*[:.)-]\s*/, "")
        .trim();

      const cleanedOptions = options
        .map((opt) => cleanText(opt))
        .filter((opt) => opt.length > 0);

      const images = extractImagesFromContainer(containerEl);

      // Cho phép câu hỏi thuần hình ảnh (không có text đề bài nhưng có <img> + các lựa chọn)
      if ((!cleanedQuestion || cleanedQuestion.length < 4) && images.length > 0) {
        cleanedQuestion = "[Câu hỏi có hình ảnh - hãy đọc nội dung trong ảnh]";
      }

      if (!cleanedQuestion || cleanedQuestion.length < 4 || cleanedOptions.length < 2) {
        return;
      }

      const imgSig = images.map((im) => (im.src || "").slice(-32)).join(",");
      const key = normalizeForDedupe(cleanedQuestion) + (imgSig ? `|img:${imgSig}` : "");
      if (!key || seenKeys.has(key)) {
        return;
      }
      seenKeys.add(key);

      if (containerEl) {
        highlightElement(containerEl);
      }

      const questionId = results.length + 1;
      const questionObj = {
        id: questionId,
        question: cleanedQuestion,
        options: cleanedOptions,
        images: images.map(({ mimeType, base64, url }) => ({ mimeType, base64, url }))
      };
      const cacheKey = buildQuestionCacheKey(questionObj);

      results.push(questionObj);

      extractedQuestionRefs.push({
        id: questionId,
        cacheKey,
        normalizedQuestion: normalizeForDedupe(cleanedQuestion),
        containerEl,
        inputRefs
      });
    };

    if (mode === "kahoot") {
      // Chế độ Kahoot ưu tiên quét nhóm nút bấm / thẻ chọn trước
      extractFromButtonChoices(addQuestion);
      extractFromFormInputs(addQuestion);
      extractFromTextBlocks(addQuestion);
    } else {
      // Chiến lược 1: Quét các nhóm input radio / checkbox
      extractFromFormInputs(addQuestion);

      // Chiến lược 2: Chỉ quét nút bấm nếu trang chưa phải trang form radio/checkbox (tránh quét nhầm nút chuyển tab/toolbar)
      if (results.length === 0) {
        extractFromButtonChoices(addQuestion);
      }

      // Chiến lược 3: Quét các khối văn bản có cấu trúc câu hỏi & lựa chọn A, B, C, D
      extractFromTextBlocks(addQuestion);
    }

    return results;
  }

  /**
   * Chiến lược 1: Tìm các câu hỏi sử dụng input[type="radio"] hoặc input[type="checkbox"].
   */
  function extractFromFormInputs(addQuestion) {
    const NON_QUIZ_FORM_SELECTOR =
      `#${WIDGET_HOST_ID}, header, nav, footer, [role="menu"], [class*="setting"], [class*="sound"], [class*="audio"], [class*="volume"], [class*="popover"], [class*="dropdown"], [class*="toolbar"], [class*="navbar"]`;

    const SETTINGS_PROMPT_REGEX =
      /^(sound|audio|music|volume|display|theme|game|quiz|general|account|notification|privacy|cookie|filter)?\s*(settings?|preferences?|options?|controls?|filters?|cài đặt|tùy chọn|âm thanh|bộ lọc)\s*$/i;

    const SETTINGS_OPTION_REGEX =
      /\b(background music|sound effects?|mute\b|unmute\b|master volume|music volume|effects? volume|fullscreen|dark mode|light mode|auto[- ]?play|nhạc nền|hiệu ứng âm thanh|tắt tiếng|âm lượng)\b/i;

    const inputs = Array.from(
      document.querySelectorAll('input[type="radio"], input[type="checkbox"]')
    ).filter((input) => {
      if (input.closest(NON_QUIZ_FORM_SELECTOR)) return false;
      // Input có thể bị ẩn bằng CSS custom nhưng label của nó vẫn hiển thị
      const label = getInputLabelElement(input);
      return isVisible(input) || (label && isVisible(label));
    });

    if (inputs.length === 0) return;

    // Nhóm input theo thuộc tính name hoặc theo phần tử cha chung gần nhất
    const groups = new Map();
    inputs.forEach((input, idx) => {
      const container = findQuestionContainer(input);
      const groupKey = input.name
        ? `name:${input.type}:${input.name}`
        : container
        ? container
        : `single:${idx}`;

      if (!groups.has(groupKey)) {
        groups.set(groupKey, []);
      }
      groups.get(groupKey).push(input);
    });

    groups.forEach((groupInputs) => {
      if (groupInputs.length < 2) return;

      const container = findCommonAncestor(groupInputs);
      if (!container || container === document.body) return;
      if (container.closest(NON_QUIZ_FORM_SELECTOR)) return;

      // Bỏ qua các bảng cài đặt có thanh trượt âm lượng/range (ví dụ Sound settings)
      if (container.querySelector('input[type="range"]')) return;

      const options = [];
      const optionTextsSet = new Set();
      const inputRefs = [];
      let settingsLikeOptionCount = 0;

      groupInputs.forEach((input, index) => {
        const rawLabelText = getInputLabelText(input);
        const labelText = rawLabelText.replace(/\n+/g, " ").replace(/[ ]{2,}/g, " ").trim();
        if (labelText) {
          if (SETTINGS_OPTION_REGEX.test(labelText)) {
            settingsLikeOptionCount++;
          }
          const expectedLetter = String.fromCharCode(65 + index);
          // Khớp cả dạng "A. Sao Thổ", "A) Sao Thổ" lẫn dạng badge tách thẻ "A Sao Thổ"
          let prefixMatch = labelText.match(/^([A-F])\s*[.):-]\s*(.+)$/i);
          if (!prefixMatch) {
            const badgeMatch = labelText.match(/^([A-F])\s+(.+)$/);
            if (badgeMatch && badgeMatch[1].toUpperCase() === expectedLetter) {
              prefixMatch = badgeMatch;
            }
          }

          const optionLetter = prefixMatch ? prefixMatch[1].toUpperCase() : expectedLetter;
          const optionBody = prefixMatch ? prefixMatch[2].trim() : labelText;
          const formatted = `${optionLetter}. ${optionBody}`;

          options.push(formatted);
          optionTextsSet.add(cleanText(labelText).toLowerCase());
          optionTextsSet.add(cleanText(optionBody).toLowerCase());
          inputRefs.push({
            input,
            type: input.type,
            letter: optionLetter,
            fullText: cleanText(formatted).toLowerCase(),
            bodyText: cleanText(optionBody).toLowerCase()
          });
        }
      });

      if (options.length < 2) return;
      // Bỏ qua nếu đa số lựa chọn là công tắc cài đặt UI/âm thanh
      if (settingsLikeOptionCount >= 2) return;

      const questionText = extractQuestionPromptFromContainer(
        container,
        groupInputs,
        optionTextsSet
      );

      if (SETTINGS_PROMPT_REGEX.test(cleanText(questionText))) return;

      addQuestion(questionText, options, container, inputRefs);
    });
  }

  function getInputLabelElement(input) {
    if (input.id) {
      const explicitLabel = document.querySelector(
        `label[for="${CSS.escape(input.id)}"]`
      );
      if (explicitLabel) return explicitLabel;
    }
    const parentLabel = input.closest("label");
    if (parentLabel) return parentLabel;
    return input.parentElement;
  }

  function getInputLabelText(input) {
    if (input.id) {
      const explicitLabel = document.querySelector(
        `label[for="${CSS.escape(input.id)}"]`
      );
      if (explicitLabel) return cleanText(explicitLabel.innerText);
    }

    const parentLabel = input.closest("label");
    if (parentLabel) {
      return cleanText(parentLabel.innerText);
    }

    if (input.nextElementSibling) {
      const nextText = cleanText(input.nextElementSibling.innerText);
      if (nextText) return nextText;
    }

    if (input.parentElement) {
      return cleanText(input.parentElement.innerText);
    }

    return "";
  }

  function findQuestionContainer(input) {
    const selectors = [
      "fieldset",
      "[class*='question']",
      "[class*='quiz-item']",
      "[class*='quiz-card']",
      "[data-question]",
      "article",
      "section"
    ];
    for (const selector of selectors) {
      const match = input.closest(selector);
      if (match && match !== document.body) return match;
    }
    return input.closest("div, li") || input.parentElement;
  }

  function findCommonAncestor(elements) {
    if (elements.length === 0) return null;
    let ancestor = elements[0].parentElement;

    while (ancestor && ancestor !== document.body) {
      const containsAll = elements.every((el) => ancestor.contains(el));
      if (containsAll) {
        // Mở rộng lên các phần tử cha miễn là vẫn chỉ chứa đúng nhóm input của câu hỏi này
        // (giúp bao trọn cả tiêu đề câu hỏi nằm phía trên danh sách đáp án)
        let expanded = ancestor;
        while (
          expanded.parentElement &&
          expanded.parentElement !== document.body &&
          expanded.parentElement !== document.documentElement
        ) {
          const parent = expanded.parentElement;
          const allInputsInParent = parent.querySelectorAll(
            'input[type="radio"], input[type="checkbox"]'
          );
          if (allInputsInParent.length === elements.length) {
            expanded = parent;
          } else {
            break;
          }
        }
        return expanded;
      }
      ancestor = ancestor.parentElement;
    }
    return null;
  }

  function extractQuestionPromptFromContainer(container, groupInputs, optionTextsSet) {
    const isInsideOption = (el) => {
      if (el.querySelector('input[type="radio"], input[type="checkbox"]')) {
        return true;
      }
      const parentLabel = el.closest("label");
      if (
        parentLabel &&
        parentLabel.querySelector('input[type="radio"], input[type="checkbox"]')
      ) {
        return true;
      }
      return false;
    };

    const isLikelyMetaBadge = (text) => {
      if (text.length <= 2) return true;
      // Bỏ qua các nhãn phụ ngắn như "Câu 1", "Đúng", "Sai", "✓ Đúng", "✕ Sai"
      if (/^(câu|question)\s*\d+\s*[:.)-]?\s*$/i.test(text)) return true;
      if (/^[✓✗✕×✔✘]?\s*(đúng|sai|chưa làm|đã chọn)$/i.test(text)) return true;
      return false;
    };

    // 1. Ưu tiên tìm thẻ legend, heading, hoặc class chứa title/prompt/stem/question-text
    const promptSelectors = [
      "legend",
      "[class*='question-text']",
      "[class*='question-title']",
      "[class*='prompt']",
      "[class*='stem']",
      "[class*='q-text']",
      "[class*='q-title']",
      "h1, h2, h3, h4, h5, h6",
      "p"
    ];

    for (const selector of promptSelectors) {
      const candidates = container.querySelectorAll(selector);
      for (const el of candidates) {
        if (!isVisible(el) || isInsideOption(el)) continue;
        const text = cleanText(el.innerText).replace(/\n+/g, " ").trim();
        if (
          text &&
          text.length >= 6 &&
          !isLikelyMetaBadge(text) &&
          !optionTextsSet.has(text.toLowerCase())
        ) {
          return text;
        }
      }
    }

    // 2. Tìm trực tiếp trong các phần tử con không chứa input của container (giữ nguyên layout live DOM)
    const nonOptionTexts = [];
    const walkForPrompt = (node) => {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
      if (!isVisible(node)) return;
      if (["SCRIPT", "STYLE", "NOSCRIPT", "BUTTON", "SVG"].includes(node.tagName)) {
        return;
      }
      if (node.querySelector('input[type="radio"], input[type="checkbox"]')) {
        // Nếu node chứa cả prompt và options thì đi sâu vào các con của nó
        Array.from(node.children).forEach(walkForPrompt);
        return;
      }
      const text = cleanText(node.innerText).replace(/\n+/g, " ").trim();
      if (
        text &&
        !isLikelyMetaBadge(text) &&
        !optionTextsSet.has(text.toLowerCase())
      ) {
        nonOptionTexts.push(text);
      }
    };

    Array.from(container.children).forEach(walkForPrompt);

    if (nonOptionTexts.length > 0) {
      // Ưu tiên đoạn văn bản có dấu '?' hoặc đoạn dài nhất (thường là nội dung câu hỏi chính)
      const withQuestionMark = nonOptionTexts.find((t) => t.includes("?"));
      if (withQuestionMark) return withQuestionMark;

      const sorted = [...nonOptionTexts].sort((a, b) => b.length - a.length);
      return sorted[0];
    }

    // 3. Nếu câu hỏi nằm ngay ở phần tử anh em phía trước container
    if (container.previousElementSibling && isVisible(container.previousElementSibling)) {
      const prevText = cleanText(container.previousElementSibling.innerText)
        .replace(/\n+/g, " ")
        .trim();
      if (prevText && prevText.length >= 6 && !isLikelyMetaBadge(prevText)) {
        return prevText;
      }
    }

    return "";
  }

  /**
   * Chiến lược 2: Quét các khối văn bản chứa cấu trúc câu hỏi và các lựa chọn A, B, C, D.
   */
  function extractFromTextBlocks(addQuestion) {
    // Tìm các khối ứng viên trước để gắn highlight chính xác
    const candidateSelectors = [
      "[class*='question']",
      "[class*='quiz']",
      "article",
      "section",
      "fieldset",
      "li",
      "div"
    ];

    const visitedContainers = new Set();
    const optionLineRegex = /^([A-F])\s*[.):-]\s+(.+)$/i;

    const candidateEls = document.querySelectorAll(candidateSelectors.join(", "));
    candidateEls.forEach((el) => {
      if (!isVisible(el) || el === document.body) return;
      if (el.querySelector('input[type="radio"], input[type="checkbox"]')) return;

      // Bỏ qua các container quá lớn chứa nhiều câu hỏi con (sẽ xử lý ở bước quét từng dòng bên dưới)
      const rawText = cleanText(el.innerText);
      if (!rawText || rawText.length < 15 || rawText.length > 2000) return;

      const lines = rawText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      const optionLines = [];
      const nonOptionLines = [];

      lines.forEach((line) => {
        if (optionLineRegex.test(line)) {
          optionLines.push(line);
        } else {
          nonOptionLines.push(line);
        }
      });

      // Một khối đơn lẻ hợp lệ thường có 1 câu hỏi (<= 3 dòng) và 2-6 lựa chọn A..F
      if (
        optionLines.length >= 2 &&
        optionLines.length <= 6 &&
        nonOptionLines.length >= 1 &&
        nonOptionLines.length <= 3
      ) {
        // Kiểm tra chắc chắn có lựa chọn A và B
        const letters = optionLines.map((l) => l.match(optionLineRegex)[1].toUpperCase());
        if (letters.includes("A") && letters.includes("B")) {
          // Tránh lấy phần tử cha nếu đã có phần tử con khớp
          const hasMatchingChild = Array.from(visitedContainers).some((child) =>
            el.contains(child)
          );
          if (!hasMatchingChild) {
            visitedContainers.add(el);
            addQuestion(nonOptionLines.join(" "), optionLines, el);
          }
        }
      }
    });

    // Fallback toàn trang theo dòng nếu trang chỉ là văn bản thuần (ví dụ một thẻ <div/pre/article> chứa nhiều câu liên tiếp)
    const bodyText = cleanText(document.body ? document.body.innerText : "");
    if (!bodyText) return;

    const allLines = bodyText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    let currentQuestion = "";
    let currentOptions = [];

    const flushCurrent = () => {
      if (currentQuestion && currentOptions.length >= 2) {
        addQuestion(currentQuestion, currentOptions, null);
      }
      currentQuestion = "";
      currentOptions = [];
    };

    const questionStartRegex = /^(câu|cau|question|bài|bai)\s*\d+\s*[:.)-]/i;
    const numberedStartRegex = /^\d+\s*[.)-]\s+.+/;

    for (let i = 0; i < allLines.length; i++) {
      const line = allLines[i];

      if (optionLineRegex.test(line)) {
        if (!currentQuestion && i > 0) {
          currentQuestion = allLines[i - 1];
        }
        currentOptions.push(line);
      } else {
        if (currentOptions.length >= 2) {
          flushCurrent();
        }
        if (
          questionStartRegex.test(line) ||
          numberedStartRegex.test(line) ||
          line.endsWith("?") ||
          line.endsWith(":")
        ) {
          currentQuestion = line;
          currentOptions = [];
        }
      }
    }

    flushCurrent();
  }

  /**
   * Chiến lược 2 (nút bấm / thẻ chọn): Nhận diện giao diện trắc nghiệm dùng nhóm <button>,
   * [role="radio"], hoặc các thẻ lựa chọn (option/answer/choice card) không có <input>.
   */
  function extractFromButtonChoices(addQuestion) {
    const NAV_OR_ACTION_REGEX =
      /^(bắt đầu|start|chơi lại|làm lại|reset|nộp bài|submit|tiếp theo|câu tiếp theo|next|quay lại|câu trước|prev|previous|thoát|exit|đóng|close|hủy|cancel|lưu|save|đảo câu hỏi|đảo đáp án|đảo cả hai|chế độ|tất cả|chưa trả lời|xem kết quả|bỏ qua|skip|continue|tiếp tục|tham gia|join|enter|vào phòng)/i;

    const isControlButton = (el, text) => {
      if (!text || text.length > 300) return true;
      if (el.closest(`#${WIDGET_HOST_ID}, nav, footer, [class*="toolbar"], [class*="pager"], [class*="nav"]`)) {
        return true;
      }
      if (NAV_OR_ACTION_REGEX.test(text)) return true;
      // Bỏ qua các nút chỉ chứa số thứ tự câu (ví dụ bảng danh sách câu 1..100)
      if (/^\d{1,3}$/.test(text)) return true;
      return false;
    };

    const isItemDisabled = (el) => {
      if (!el) return true;
      if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
        return true;
      }
      const style = window.getComputedStyle(el);
      if (style.pointerEvents === "none") return true;
      return false;
    };

    const isResultBannerText = (text) => {
      const cleaned = cleanText(text).replace(/\n+/g, " ").trim();
      if (!cleaned || cleaned.length > 80) return false;
      if (
        /^[✓✗✕×✔✘🎉🔥👏👍👎\s]*(incorrect|correct|wrong|right|time'?s\s*up|out\s*of\s*time|chính\s*xác|đúng\s*rồi|sai\s*rồi|chưa\s*đúng|hết\s*giờ)\s*[!.]*$/i.test(
          cleaned
        )
      ) {
        return true;
      }
      if (/^waiting\s+for\s+(the\s+)?(teacher|host|players?|next)\b/i.test(cleaned)) {
        return true;
      }
      return false;
    };

    const hasVisibleResultBanner = (rootEl, excludedEl) => {
      if (!rootEl) return false;
      const nodes = rootEl.querySelectorAll("h1, h2, h3, h4, p, div, span");
      for (const el of nodes) {
        if (
          !isVisible(el) ||
          el === excludedEl ||
          excludedEl.contains(el) ||
          el.contains(excludedEl) ||
          el.closest(`#${WIDGET_HOST_ID}`)
        ) {
          continue;
        }
        // Chỉ xét các phần tử lá hoặc phần tử chứa text ngắn để tránh quét cả khối lớn
        if (el.children.length > 2) continue;
        const text = cleanText(el.innerText).replace(/\n+/g, " ").trim();
        if (isResultBannerText(text)) {
          return true;
        }
      }
      return false;
    };

    const cleanOptionButtonText = (el, index) => {
      const raw = cleanText(el.innerText).replace(/\n+/g, " ").replace(/[ ]{2,}/g, " ").trim();
      // Loại bỏ các ký hiệu hình học trang trí ở đầu nút (▲, ◆, ●, ■, ★...)
      const withoutShapes = raw.replace(/^[▲△▼▽◆◇●○■□★☆♦♣♠♥•·\s]+/, "").trim();
      if (!withoutShapes) return "";

      const expectedLetter = String.fromCharCode(65 + index);
      let prefixMatch = withoutShapes.match(/^([A-F])\s*[.):-]\s*(.+)$/i);
      if (!prefixMatch) {
        const badgeMatch = withoutShapes.match(/^([A-F])\s+(.+)$/);
        if (badgeMatch && badgeMatch[1].toUpperCase() === expectedLetter) {
          prefixMatch = badgeMatch;
        }
      }

      const letter = prefixMatch ? prefixMatch[1].toUpperCase() : expectedLetter;
      const body = prefixMatch ? prefixMatch[2].trim() : withoutShapes;
      return `${letter}. ${body}`;
    };

    const optionGroupCandidates = new Set();

    // 1. Ưu tiên chuẩn ARIA role="radiogroup" hoặc các container có class gợi ý đáp án
    document
      .querySelectorAll(
        '[role="radiogroup"], [class*="answer"], [class*="option"], [class*="choice"]'
      )
      .forEach((el) => {
        if (isVisible(el) && !el.closest(`#${WIDGET_HOST_ID}`)) {
          optionGroupCandidates.add(el);
        }
      });

    // 2. Gom các container chứa trực tiếp 2..6 nút bấm lựa chọn
    document
      .querySelectorAll('button, [role="radio"], [role="option"], [data-option], [data-answer]')
      .forEach((btn) => {
        if (!isVisible(btn) || btn.closest(`#${WIDGET_HOST_ID}`)) return;
        const parent = btn.parentElement;
        if (parent && parent !== document.body && parent !== document.documentElement) {
          optionGroupCandidates.add(parent);
        }
      });

    const usedButtons = new Set();

    optionGroupCandidates.forEach((groupEl) => {
      if (!isVisible(groupEl)) return;
      if (groupEl.querySelector('input[type="radio"], input[type="checkbox"]')) return;

      // Lấy các nút/thẻ lựa chọn trực tiếp (hoặc lồng 1 cấp trong li/div) thuộc groupEl
      const directItems = Array.from(groupEl.children)
        .map((child) => {
          if (
            child.matches(
              'button, [role="radio"], [role="option"], [data-option], [data-answer], [class*="option"], [class*="answer"], [class*="choice"]'
            )
          ) {
            return child;
          }
          const innerBtn = child.querySelector(
            ':scope > button, :scope > [role="radio"], :scope > [role="option"]'
          );
          return innerBtn || null;
        })
        .filter((el) => el && isVisible(el) && !usedButtons.has(el));

      if (directItems.length < 2 || directItems.length > 6) return;

      const validItems = [];
      const optionTexts = [];
      const optionTextsSet = new Set();
      const buttonRefs = [];

      for (let i = 0; i < directItems.length; i++) {
        const item = directItems[i];
        const rawText = cleanText(item.innerText).replace(/\n+/g, " ").trim();
        if (isControlButton(item, rawText)) {
          return; // Nếu trong nhóm có nút điều khiển (Next/Submit/số câu), bỏ qua nhóm này
        }
        const formatted = cleanOptionButtonText(item, i);
        if (!formatted) return;

        const letterMatch = formatted.match(/^([A-F])\.\s*(.*)$/i);
        const letter = letterMatch ? letterMatch[1].toUpperCase() : String.fromCharCode(65 + i);
        const body = letterMatch ? letterMatch[2].trim() : formatted;

        validItems.push(item);
        optionTexts.push(formatted);
        optionTextsSet.add(rawText.toLowerCase());
        optionTextsSet.add(body.toLowerCase());
        buttonRefs.push({
          input: item,
          type: "button",
          letter,
          fullText: formatted.toLowerCase(),
          bodyText: body.toLowerCase()
        });
      }

      if (validItems.length < 2) return;

      // Bỏ qua nếu toàn bộ nút đáp án đã bị khóa/vô hiệu hóa (màn hình kết quả sau khi chọn hoặc hết giờ)
      if (validItems.every(isItemDisabled)) return;

      // Tìm đề bài câu hỏi ở container cha hoặc phần tử đứng ngay trước groupEl
      const { promptText, highlightEl } = findPromptForButtonGroup(
        groupEl,
        optionTextsSet
      );

      const targetContainer = highlightEl || groupEl.parentElement || groupEl;

      // Ở chế độ Kahoot, nếu màn hình đang hiển thị banner kết quả ("Incorrect", "Correct", "Waiting for the teacher...")
      // thì bỏ qua hoàn toàn để không quét nhầm màn hình chấm điểm thành câu hỏi mới
      if (
        activeScanMode === "kahoot" &&
        hasVisibleResultBanner(targetContainer, groupEl)
      ) {
        return;
      }

      const hasImages = extractImagesFromContainer(targetContainer).length > 0;
      if (!promptText && !hasImages) return;

      validItems.forEach((btn) => usedButtons.add(btn));
      addQuestion(promptText, optionTexts, targetContainer, buttonRefs);
    });
  }

  function findPromptForButtonGroup(groupEl, optionTextsSet) {
    const isMetaText = (text) => {
      if (!text || text.length < 6) return true;
      if (/^(câu|question)\s*\d+(\s*\/\s*\d+)?\s*[:.)-]?\s*$/i.test(text)) return true;
      if (/^\d+\s*(\/\s*\d+)?(\s*s|\s*giây)?$/i.test(text)) return true;
      if (/^(điểm|score|thời gian|time)\s*[:.]?\s*\d*/i.test(text) && text.length < 25) {
        return true;
      }
      // Bỏ qua các nhãn kết quả / chấm điểm / trạng thái chờ trên các trang kiểu Kahoot
      if (
        /^[✓✗✕×✔✘🎉🔥👏👍👎\s]*(incorrect|correct|wrong|right|time'?s\s*up|out\s*of\s*time|chính\s*xác|đúng\s*rồi|sai\s*rồi|chưa\s*đúng|hết\s*giờ)\s*[!.]*$/i.test(
          text
        )
      ) {
        return true;
      }
      if (/^[+-]?\d+\s*(points?|pts?|điểm)\b/i.test(text) && text.length < 30) {
        return true;
      }
      if (/^(total|tổng|streak|chuỗi)\s*[:.]?\s*\d+/i.test(text) && text.length < 30) {
        return true;
      }
      if (
        /^(waiting\s+for|đang\s+chờ|sound\s+settings|enable\s+fullscreen|disable\s+fullscreen|exit\s+fullscreen|fullscreen)/i.test(
          text
        ) &&
        text.length < 50
      ) {
        return true;
      }
      return false;
    };

    const extractPromptExcluding = (rootEl, excludedEl) => {
      const promptSelectors = [
        "[class*='question-text']",
        "[class*='question-title']",
        "[class*='question']",
        "[class*='prompt']",
        "[class*='title']",
        "h1, h2, h3, h4",
        "p"
      ];

      for (const selector of promptSelectors) {
        const nodes = rootEl.querySelectorAll(selector);
        for (const el of nodes) {
          if (!isVisible(el) || el === excludedEl || excludedEl.contains(el) || el.contains(excludedEl)) {
            continue;
          }
          if (el.closest(`#${WIDGET_HOST_ID}, nav, footer`)) continue;
          const text = cleanText(el.innerText).replace(/\n+/g, " ").trim();
          if (
            text &&
            text.length <= 600 &&
            !isMetaText(text) &&
            !optionTextsSet.has(text.toLowerCase())
          ) {
            return text;
          }
        }
      }

      // Fallback: kiểm tra các phần tử anh em đứng trước excludedEl trong rootEl
      const candidates = [];
      for (const child of Array.from(rootEl.children)) {
        if (child === excludedEl || child.contains(excludedEl)) break;
        if (!isVisible(child) || child.closest(`#${WIDGET_HOST_ID}, nav, footer`)) {
          continue;
        }
        const text = cleanText(child.innerText).replace(/\n+/g, " ").trim();
        if (
          text &&
          text.length <= 600 &&
          !isMetaText(text) &&
          !optionTextsSet.has(text.toLowerCase())
        ) {
          candidates.push(text);
        }
      }

      if (candidates.length > 0) {
        const withQ = candidates.find((t) => t.includes("?"));
        if (withQ) return withQ;
        return candidates.sort((a, b) => b.length - a.length)[0];
      }

      return "";
    };

    // Đi ngược lên tới document.body (tối đa 6 cấp) để tìm khung câu hỏi bao gồm cả đề bài và nhóm nút đáp án
    let current = groupEl.parentElement;
    const maxDepth = activeScanMode === "kahoot" ? 6 : 3;
    for (let depth = 0; depth < maxDepth && current && current !== document.documentElement; depth++) {
      const prompt = extractPromptExcluding(current, groupEl);
      if (prompt) {
        return {
          promptText: prompt,
          highlightEl: current === document.body ? groupEl : current
        };
      }
      current = current.parentElement;
    }

    return { promptText: "", highlightEl: groupEl };
  }

  /**
   * Tự động điền đáp án vào các thẻ input[type="radio"] và input[type="checkbox"] trên trang.
   */
  function autoFillAnswersOnPage(results) {
    if (!Array.isArray(results) || results.length === 0) {
      return { filledCount: 0, totalCount: 0 };
    }

    // Nếu người dùng mở lại popup sau khi reload trang mà chưa quét lại, tự động quét DOM để lấy tham chiếu input
    if (extractedQuestionRefs.length === 0) {
      extractMultipleChoiceQuestions();
    }

    let filledCount = 0;

    results.forEach((result) => {
      const targetAnswer = cleanText(result.correctAnswer || "");
      if (!targetAnswer) return;

      // Tìm câu hỏi tương ứng theo ID trước, nếu không thấy thì so khớp theo nội dung câu hỏi
      let ref = extractedQuestionRefs.find((item) => item.id === Number(result.id));
      if (!ref && result.question) {
        const normQ = normalizeForDedupe(result.question);
        ref = extractedQuestionRefs.find(
          (item) =>
            item.normalizedQuestion === normQ ||
            (normQ.length >= 10 &&
              (item.normalizedQuestion.includes(normQ) ||
                normQ.includes(item.normalizedQuestion)))
        );
      }

      if (!ref || !ref.inputRefs || ref.inputRefs.length === 0) {
        return;
      }

      const matchedRefs = findMatchingInputRefs(ref.inputRefs, targetAnswer);
      if (matchedRefs.length === 0) {
        return;
      }

      const isCheckboxGroup = ref.inputRefs[0].type === "checkbox";
      if (isCheckboxGroup) {
        // Bỏ chọn các checkbox không khớp trước, rồi chọn các checkbox khớp
        ref.inputRefs.forEach((optRef) => {
          const shouldCheck = matchedRefs.includes(optRef);
          setInputChecked(optRef.input, shouldCheck);
        });
      } else {
        setInputChecked(matchedRefs[0].input, true);
      }

      filledCount++;
    });

    return { filledCount, totalCount: results.length };
  }

  /**
   * So khớp chuỗi correctAnswer từ AI với danh sách lựa chọn input của câu hỏi.
   */
  function findMatchingInputRefs(inputRefs, targetAnswer) {
    const isCheckbox = inputRefs[0]?.type === "checkbox";
    const normalizedAnswer = cleanText(targetAnswer).toLowerCase();

    if (isCheckbox) {
      // Tách nhiều đáp án nếu AI trả về dạng "A. HTTP, B. HTTPS" hoặc "A và B"
      const parts = targetAnswer
        .split(/\s*(?:,|;|\bvà\b|\band\b|\n|\+)\s*/i)
        .map((p) => p.trim())
        .filter(Boolean);

      const matched = new Set();
      parts.forEach((part) => {
        const single = matchSingleOption(inputRefs, part);
        if (single) matched.add(single);
      });

      if (matched.size > 0) {
        return Array.from(matched);
      }
    }

    const singleMatch = matchSingleOption(inputRefs, targetAnswer);
    return singleMatch ? [singleMatch] : [];
  }

  function matchSingleOption(inputRefs, answerText) {
    const cleaned = cleanText(answerText);
    const lower = cleaned.toLowerCase();
    const strippedAnswer = lower
      .replace(/^(?:đáp án\s*)?[a-f]\s*[.):-]\s*/i, "")
      .trim();

    // 1. Ưu tiên khớp chính xác NỘI DUNG đáp án trước (tránh chọn sai khi trang web đảo vị trí A/B/C/D!)
    if (strippedAnswer.length > 0) {
      const exactBodyMatch = inputRefs.find(
        (ref) => ref.bodyText === strippedAnswer || ref.fullText === lower
      );
      if (exactBodyMatch) return exactBodyMatch;

      // 2. Khớp chứa chuỗi duy nhất (khi AI rút gọn hoặc thêm ghi chú nhẹ)
      if (strippedAnswer.length >= 2) {
        const partialMatches = inputRefs.filter(
          (ref) =>
            (ref.bodyText.length >= 2 && strippedAnswer.includes(ref.bodyText)) ||
            ref.bodyText.includes(strippedAnswer)
        );
        if (partialMatches.length === 1) {
          return partialMatches[0];
        }
      }
    }

    // 3. Fallback cuối cùng: khớp theo ký tự lựa chọn (A, B, C, D...) nếu AI chỉ trả về mỗi chữ cái
    const leadingLetterMatch = cleaned.match(/^(?:đáp án\s*)?([A-F])(?:\s*[.):-]\s*|\s*$)/i);
    if (leadingLetterMatch) {
      const letter = leadingLetterMatch[1].toUpperCase();
      const byLetter = inputRefs.find((ref) => ref.letter === letter);
      if (byLetter) return byLetter;
    }

    return null;
  }

  /**
   * Cập nhật lại ký tự A/B/C/D của đáp án từ bộ nhớ đệm cho khớp với thứ tự đáp án mới (khi trang đảo đáp án).
   */
  function remapCachedAnswerToCurrentOptions(cachedAnswer, questionId) {
    const ref = extractedQuestionRefs.find((item) => item.id === Number(questionId));
    if (!ref || !ref.inputRefs || ref.inputRefs.length === 0) {
      return cachedAnswer;
    }

    const matchedRefs = findMatchingInputRefs(ref.inputRefs, cachedAnswer);
    if (matchedRefs.length === 0) {
      return cachedAnswer;
    }

    return matchedRefs
      .map((optRef) => {
        const originalText = cleanText(
          optRef.input.tagName === "INPUT"
            ? getInputLabelText(optRef.input)
            : optRef.input.innerText
        )
          .replace(/\n+/g, " ")
          .replace(/^[▲△▼▽◆◇●○■□★☆•·\s]+/, "")
          .replace(/^[A-F]\s*[.):-]\s*/i, "")
          .trim();
        return `${optRef.letter}. ${originalText || optRef.bodyText}`;
      })
      .join(", ");
  }

  /**
   * Chọn/bỏ chọn input (radio/checkbox) hoặc bấm nút lựa chọn (button/role="radio") trên trang.
   */
  function setInputChecked(el, shouldCheck) {
    if (!el || !document.contains(el)) return;

    if (el.tagName === "INPUT") {
      if (el.checked !== shouldCheck) {
        el.click();
        if (el.checked !== shouldCheck) {
          el.checked = shouldCheck;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      return;
    }

    // Xử lý nút bấm / thẻ chọn (<button>, [role="radio"], ...)
    if (shouldCheck && !el.disabled && el.getAttribute("aria-disabled") !== "true") {
      el.click();
    }
  }

  // =========================================================================
  // AUTO-WATCH (MutationObserver) & FLOATING WIDGET (Shadow DOM)
  // =========================================================================

  function buildQuestionCacheKey(q) {
    if (!q) return "";
    const qNorm = normalizeForDedupe(q.question || "");
    const optsNorm = Array.isArray(q.options)
      ? q.options
          .map((opt) =>
            normalizeForDedupe(String(opt).replace(/^[A-F]\s*[.):-]\s*/i, ""))
          )
          .filter(Boolean)
          .sort()
          .join("|")
      : "";
    const imgSig = Array.isArray(q.images)
      ? q.images
          .map((im) => {
            if (!im) return "";
            if (im.url) return im.url.slice(-40);
            if (im.base64) return `${im.base64.length}:${im.base64.slice(0, 24)}`;
            return "";
          })
          .filter(Boolean)
          .join(",")
      : "";

    if (!qNorm && !optsNorm && !imgSig) return "";
    return `${qNorm}::${optsNorm}${imgSig ? `::img:${imgSig}` : ""}`;
  }

  function computeQuestionsSignature(questions) {
    if (!Array.isArray(questions) || questions.length === 0) return "";
    return questions.map((q) => buildQuestionCacheKey(q)).join(";;");
  }

  function cacheResults(results, sourceQuestions = null) {
    if (!Array.isArray(results)) return;
    results.forEach((item) => {
      let key = "";
      if (Array.isArray(sourceQuestions)) {
        const matchedQ = sourceQuestions.find((q) => Number(q.id) === Number(item.id));
        if (matchedQ) {
          key = buildQuestionCacheKey(matchedQ);
        }
      }
      if (!key) {
        const ref = extractedQuestionRefs.find((r) => Number(r.id) === Number(item.id));
        if (ref && ref.cacheKey) {
          key = ref.cacheKey;
        }
      }
      if (!key) {
        key = normalizeForDedupe(item.question || "");
      }
      if (key) {
        resultCache.set(key, item);
      }
    });
  }

  function startMutationWatcher() {
    // Quản lý bộ quét nhanh 800ms dành riêng cho chế độ Kahoot
    if (activeScanMode === "kahoot") {
      if (!kahootPollTimer) {
        kahootPollTimer = setInterval(() => {
          if (isWatchActive && activeScanMode === "kahoot" && !isAnalyzingInContent) {
            scanAndAnalyzeCurrentPage(false);
          }
        }, 800);
      }
    } else if (kahootPollTimer) {
      clearInterval(kahootPollTimer);
      kahootPollTimer = null;
    }

    if (domObserver || !document.body) return;

    domObserver = new MutationObserver((mutations) => {
      if (!isWatchActive) return;

      // Bỏ qua các thay đổi do chính Floating Widget gây ra
      const isRelevant = mutations.some((m) => {
        const target = m.target;
        if (!target) return false;
        if (target.id === WIDGET_HOST_ID) return false;
        if (target.nodeType === Node.ELEMENT_NODE && target.closest(`#${WIDGET_HOST_ID}`)) {
          return false;
        }
        return true;
      });

      if (!isRelevant) return;

      clearTimeout(mutationDebounceTimer);
      mutationDebounceTimer = setTimeout(() => {
        if (isWatchActive) {
          scanAndAnalyzeCurrentPage(false);
        }
      }, activeScanMode === "kahoot" ? 300 : 700);
    });

    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden"]
    });
  }

  function isExtensionContextValid() {
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function safeStorageSet(obj) {
    if (!isExtensionContextValid()) return;
    try {
      chrome.storage.local.set(obj).catch(() => {});
    } catch (_) {
      // Bỏ qua nếu extension vừa được reload
    }
  }

  function safeRuntimeSendMessage(payload) {
    if (!isExtensionContextValid()) return;
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch (_) {
      // Bỏ qua nếu extension vừa được reload
    }
  }

  function stopWatchMode(updateStorage = true) {
    isWatchActive = false;
    isAnalyzingInContent = false;
    lastScannedSignature = "";
    clearTimeout(mutationDebounceTimer);
    if (kahootPollTimer) {
      clearInterval(kahootPollTimer);
      kahootPollTimer = null;
    }
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    clearHighlights();
    unmountFloatingWidget();

    if (updateStorage) {
      safeStorageSet({ isScanActive: false });
      safeRuntimeSendMessage({ action: "CANCEL_ANALYSIS" });
    }
  }

  async function scanAndAnalyzeCurrentPage(forceRescan = false) {
    if (!isWatchActive) return;
    // Cho phép nút "Quét câu này" (forceRescan = true) chạy lại ngay cả khi phiên trước bị treo
    if (!forceRescan && isAnalyzingInContent) return;

    if (!isExtensionContextValid()) {
      setWidgetStatus(
        "Tiện ích vừa được tải lại. Vui lòng nhấn F5 tải lại trang web này.",
        "error"
      );
      return;
    }

    clearHighlights();
    const questions = extractMultipleChoiceQuestions();
    const signature = computeQuestionsSignature(questions);

    if (!forceRescan && signature === lastScannedSignature) {
      return;
    }
    lastScannedSignature = signature;

    if (questions.length === 0) {
      currentWidgetResults = [];
      renderWidgetResults([]);
      setWidgetStatus("Chưa phát hiện câu hỏi. Đang chờ câu mới...", "idle");
      return;
    }

    // Kiểm tra cache trước để câu đã từng phân tích hiển thị tức thì
    const uncachedQuestions = [];
    const cachedMap = new Map();

    questions.forEach((q) => {
      const key = buildQuestionCacheKey(q);
      if (!forceRescan && key && resultCache.has(key)) {
        const cached = resultCache.get(key);
        cachedMap.set(q.id, {
          ...cached,
          id: q.id,
          question: q.question,
          correctAnswer: remapCachedAnswerToCurrentOptions(
            cached.correctAnswer,
            q.id
          )
        });
      } else {
        uncachedQuestions.push(q);
      }
    });

    if (uncachedQuestions.length === 0) {
      const merged = questions.map((q) => cachedMap.get(q.id));
      currentWidgetResults = merged;
      renderWidgetResults(merged);
      if (autoSelectEnabled && merged.length > 0) {
        const stats = autoFillAnswersOnPage(merged);
        setWidgetStatus(
          stats.filledCount > 0
            ? `Đã tải nhanh & tự chọn ${stats.filledCount}/${merged.length} câu`
            : `Đã tải nhanh ${merged.length} câu (từ bộ nhớ đệm)`,
          "active"
        );
      } else {
        setWidgetStatus(`Đã tải nhanh ${merged.length} câu (từ bộ nhớ đệm)`, "active");
      }
      safeStorageSet({ lastResults: merged });
      return;
    }

    isAnalyzingInContent = true;
    setWidgetStatus(
      `Phát hiện ${questions.length} câu. Đang hỏi Gemini AI...`,
      "loading"
    );

    try {
      const response = await chrome.runtime.sendMessage({
        action: "ANALYZE_QUESTIONS",
        questions: uncachedQuestions,
        mode: activeScanMode,
        fromContent: true
      });

      if (!isWatchActive) return;

      if (!response || !response.success) {
        throw new Error(response?.error || "Không thể phân tích câu hỏi.");
      }

      const freshResults = response.results || [];
      cacheResults(freshResults, uncachedQuestions);

      freshResults.forEach((item) => {
        cachedMap.set(Number(item.id), item);
      });

      const merged = questions.map((q) => {
        return (
          cachedMap.get(q.id) || {
            id: q.id,
            question: q.question,
            correctAnswer: "Chưa xác định",
            explanation: "Không có dữ liệu phân tích."
          }
        );
      });

      currentWidgetResults = merged;
      renderWidgetResults(merged);
      if (autoSelectEnabled && merged.length > 0) {
        const stats = autoFillAnswersOnPage(merged);
        setWidgetStatus(
          stats.filledCount > 0
            ? `Đã phân tích & tự chọn ${stats.filledCount}/${merged.length} câu`
            : `Đã phân tích ${merged.length} câu hỏi`,
          "active"
        );
      } else {
        setWidgetStatus(`Đã phân tích ${merged.length} câu hỏi`, "active");
      }
      safeStorageSet({ lastResults: merged });
    } catch (err) {
      if (isWatchActive) {
        const msg = String(err?.message || "");
        if (msg.includes("Extension context invalidated")) {
          setWidgetStatus(
            "Tiện ích vừa được tải lại. Vui lòng nhấn F5 tải lại trang web này.",
            "error"
          );
        } else {
          setWidgetStatus(msg || "Lỗi khi phân tích câu hỏi.", "error");
        }
      }
    } finally {
      isAnalyzingInContent = false;
    }
  }

  function mountFloatingWidget() {
    if (widgetHost && document.contains(widgetHost)) {
      return;
    }

    widgetHost = document.createElement("div");
    widgetHost.id = WIDGET_HOST_ID;
    widgetHost.style.position = "fixed";
    widgetHost.style.bottom = "16px";
    widgetHost.style.right = "16px";
    widgetHost.style.zIndex = "2147483647";

    widgetShadow = widgetHost.attachShadow({ mode: "open" });
    widgetShadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
        .panel {
          width: 340px;
          max-width: calc(100vw - 24px);
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 12px;
          box-shadow: 0 12px 28px rgba(15, 23, 42, 0.18);
          overflow: hidden;
          color: #0f172a;
          font-size: 12.5px;
        }
        .header {
          background: #1d4ed8;
          color: #ffffff;
          padding: 9px 12px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .title-wrap {
          display: flex;
          align-items: center;
          gap: 6px;
          font-weight: 700;
          font-size: 13px;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #4ade80;
          flex-shrink: 0;
        }
        .dot.loading { background: #facc15; }
        .dot.error { background: #f87171; }
        .header-btns {
          display: flex;
          gap: 4px;
        }
        .icon-btn {
          background: rgba(255, 255, 255, 0.18);
          color: #ffffff;
          border: none;
          border-radius: 5px;
          width: 24px;
          height: 24px;
          cursor: pointer;
          font-size: 12px;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          justify-content: center;
        }
        .icon-btn:hover { background: rgba(255, 255, 255, 0.3); }
        .body {
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .body.collapsed { display: none; }
        .status {
          font-size: 12px;
          padding: 6px 8px;
          border-radius: 6px;
          background: #f1f5f9;
          color: #334155;
        }
        .status.loading { background: #eff6ff; color: #1d4ed8; }
        .status.active { background: #ecfdf5; color: #065f46; }
        .status.error { background: #fef2f2; color: #991b1b; }
        .actions {
          display: flex;
          gap: 6px;
        }
        .btn {
          flex: 1;
          border: none;
          border-radius: 6px;
          padding: 7px 10px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
        }
        .btn-scan { background: #2563eb; color: #ffffff; }
        .btn-scan:hover { background: #1d4ed8; }
        .btn-fill { background: #10b981; color: #ffffff; }
        .btn-fill:hover { background: #059669; }
        .btn:disabled { opacity: 0.55; cursor: not-allowed; }
        .list {
          max-height: 240px;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .item {
          border: 1px solid #e2e8f0;
          border-radius: 7px;
          padding: 8px 9px;
          background: #f8fafc;
        }
        .item-q {
          font-weight: 600;
          margin-bottom: 4px;
          color: #0f172a;
        }
        .item-a {
          color: #065f46;
          background: #dcfce7;
          padding: 4px 6px;
          border-radius: 4px;
          font-weight: 600;
          margin-bottom: 4px;
        }
        .item-e {
          color: #475569;
          font-size: 11.5px;
          line-height: 1.4;
        }
      </style>
      <div class="panel">
        <div id="qsaHeader" class="header">
          <div class="title-wrap">
            <span id="qsaDot" class="dot"></span>
            <span id="qsaTitle">Quiz Study Assistant</span>
          </div>
          <div class="header-btns">
            <button id="qsaCollapseBtn" class="icon-btn" type="button" title="Thu gọn / Mở rộng">—</button>
            <button id="qsaCloseBtn" class="icon-btn" type="button" title="Tắt chế độ quét">✕</button>
          </div>
        </div>
        <div id="qsaBody" class="body">
          <div id="qsaStatus" class="status">Đang theo dõi câu hỏi mới...</div>
          <div class="actions">
            <button id="qsaScanBtn" class="btn btn-scan" type="button">Quét câu này</button>
            <button id="qsaFillBtn" class="btn btn-fill" type="button" disabled>Tự điền đáp án</button>
          </div>
          <div id="qsaList" class="list"></div>
        </div>
      </div>
    `;

    (document.body || document.documentElement).appendChild(widgetHost);
    updateWidgetModeUI();

    const collapseBtn = widgetShadow.getElementById("qsaCollapseBtn");
    const closeBtn = widgetShadow.getElementById("qsaCloseBtn");
    const scanBtn = widgetShadow.getElementById("qsaScanBtn");
    const fillBtn = widgetShadow.getElementById("qsaFillBtn");
    const bodyEl = widgetShadow.getElementById("qsaBody");

    collapseBtn.addEventListener("click", () => {
      isWidgetCollapsed = !isWidgetCollapsed;
      bodyEl.classList.toggle("collapsed", isWidgetCollapsed);
      collapseBtn.textContent = isWidgetCollapsed ? "+" : "—";
    });

    closeBtn.addEventListener("click", () => {
      stopWatchMode(true);
    });

    scanBtn.addEventListener("click", () => {
      scanAndAnalyzeCurrentPage(true);
    });

    fillBtn.addEventListener("click", () => {
      const stats = autoFillAnswersOnPage(currentWidgetResults);
      if (stats.filledCount > 0) {
        setWidgetStatus(
          `Đã tự điền ${stats.filledCount}/${stats.totalCount} câu trên trang!`,
          "active"
        );
      } else {
        setWidgetStatus("Không tìm thấy ô radio/checkbox để điền.", "error");
      }
    });
  }

  function updateWidgetModeUI() {
    if (!widgetShadow) return;
    const headerEl = widgetShadow.getElementById("qsaHeader");
    const titleEl = widgetShadow.getElementById("qsaTitle");
    const fillBtn = widgetShadow.getElementById("qsaFillBtn");
    const isKahoot = activeScanMode === "kahoot";

    if (headerEl) {
      headerEl.style.background = isKahoot ? "#7c3aed" : "#1d4ed8";
    }
    if (titleEl) {
      titleEl.textContent = isKahoot
        ? "Quiz Study Assistant (Kahoot)"
        : "Quiz Study Assistant";
    }
    if (fillBtn) {
      fillBtn.style.display = "";
    }
  }

  function unmountFloatingWidget() {
    if (widgetHost && widgetHost.parentNode) {
      widgetHost.parentNode.removeChild(widgetHost);
    }
    widgetHost = null;
    widgetShadow = null;
  }

  function setWidgetStatus(text, type = "idle") {
    if (!widgetShadow) return;
    const statusEl = widgetShadow.getElementById("qsaStatus");
    const dotEl = widgetShadow.getElementById("qsaDot");
    if (statusEl) {
      statusEl.textContent = text;
      statusEl.className = `status ${type}`;
    }
    if (dotEl) {
      dotEl.className = `dot ${type}`;
    }
  }

  function renderWidgetResults(results) {
    if (!widgetShadow) return;
    const listEl = widgetShadow.getElementById("qsaList");
    const fillBtn = widgetShadow.getElementById("qsaFillBtn");
    if (!listEl) return;

    listEl.innerHTML = "";
    const items = Array.isArray(results) ? results : [];
    if (fillBtn) {
      fillBtn.disabled = items.length === 0;
    }

    items.forEach((item, index) => {
      const card = document.createElement("div");
      card.className = "item";

      const q = document.createElement("div");
      q.className = "item-q";
      q.textContent = `Câu ${item.id || index + 1}: ${item.question || ""}`;

      const a = document.createElement("div");
      a.className = "item-a";
      a.textContent = `Đáp án: ${item.correctAnswer || "Chưa xác định"}`;

      const e = document.createElement("div");
      e.className = "item-e";
      e.textContent = item.explanation || "";

      card.appendChild(q);
      card.appendChild(a);
      card.appendChild(e);
      listEl.appendChild(card);
    });
  }
})();
