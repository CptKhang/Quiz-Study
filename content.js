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
  let domObserver = null;
  let mutationDebounceTimer = null;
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
        mountFloatingWidget();
        const questions = extractMultipleChoiceQuestions();
        lastScannedSignature = computeQuestionsSignature(questions);
        startMutationWatcher();

        if (questions.length > 0) {
          setWidgetStatus(
            `Đang phân tích ${questions.length} câu hỏi...`,
            "loading"
          );
        } else {
          setWidgetStatus("Chưa thấy câu hỏi nào. Đang theo dõi trang...", "idle");
        }

        sendResponse({ success: true, questions });
      } catch (err) {
        sendResponse({
          success: false,
          error: "Lỗi khi quét nội dung trang: " + err.message
        });
      }
      return true;
    }

    if (message.action === "UPDATE_WIDGET_RESULTS") {
      const results = Array.isArray(message.results) ? message.results : [];
      cacheResults(results);
      currentWidgetResults = results;
      if (isWatchActive) {
        mountFloatingWidget();
        renderWidgetResults(results);
        setWidgetStatus(`Đã phân tích ${results.length} câu hỏi`, "active");
      }
      sendResponse({ success: true });
      return true;
    }

    if (message.action === "UPDATE_WIDGET_ERROR") {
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
      const { isScanActive, geminiApiKey } = await chrome.storage.local.get([
        "isScanActive",
        "geminiApiKey"
      ]);
      if (isScanActive && geminiApiKey && geminiApiKey.trim()) {
        isWatchActive = true;
        mountFloatingWidget();
        startMutationWatcher();
        // Đợi ngắn cho trang render xong (hữu ích với SPA) rồi quét trang mới
        setTimeout(() => {
          if (isWatchActive) {
            scanAndAnalyzeCurrentPage(false);
          }
        }, 600);
      }
    } catch (_) {
      // Bỏ qua nếu không đọc được storage
    }
  }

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

  /**
   * Trích xuất danh sách câu hỏi trắc nghiệm từ DOM bằng 2 chiến lược kết hợp:
   * 1) Dựa trên thẻ input[type="radio"] và input[type="checkbox"]
   * 2) Dựa trên cấu trúc văn bản câu hỏi + các lựa chọn A, B, C, D...
   */
  function extractMultipleChoiceQuestions() {
    const results = [];
    const seenKeys = new Set();
    extractedQuestionRefs = [];

    const addQuestion = (questionText, options, containerEl, inputRefs = []) => {
      const cleanedQuestion = cleanText(questionText)
        .replace(/^(câu|question)\s*\d+\s*[:.)-]\s*/i, "")
        .replace(/^\d+\s*[:.)-]\s*/, "")
        .trim();

      const cleanedOptions = options
        .map((opt) => cleanText(opt))
        .filter((opt) => opt.length > 0);

      if (!cleanedQuestion || cleanedQuestion.length < 4 || cleanedOptions.length < 2) {
        return;
      }

      const key = normalizeForDedupe(cleanedQuestion);
      if (!key || seenKeys.has(key)) {
        return;
      }
      seenKeys.add(key);

      if (containerEl) {
        highlightElement(containerEl);
      }

      const questionId = results.length + 1;
      results.push({
        id: questionId,
        question: cleanedQuestion,
        options: cleanedOptions
      });

      extractedQuestionRefs.push({
        id: questionId,
        normalizedQuestion: key,
        containerEl,
        inputRefs
      });
    };

    // Chiến lược 1: Quét các nhóm input radio / checkbox
    extractFromFormInputs(addQuestion);

    // Chiến lược 2: Quét các khối văn bản có cấu trúc câu hỏi & lựa chọn A, B, C, D
    extractFromTextBlocks(addQuestion);

    return results;
  }

  /**
   * Chiến lược 1: Tìm các câu hỏi sử dụng input[type="radio"] hoặc input[type="checkbox"].
   */
  function extractFromFormInputs(addQuestion) {
    const inputs = Array.from(
      document.querySelectorAll('input[type="radio"], input[type="checkbox"]')
    ).filter((input) => {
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

      const options = [];
      const optionTextsSet = new Set();
      const inputRefs = [];

      groupInputs.forEach((input, index) => {
        const labelText = getInputLabelText(input);
        if (labelText) {
          const letter = String.fromCharCode(65 + index);
          const prefixMatch = labelText.match(/^([A-F])\s*[.):-]\s*(.*)$/i);
          const optionLetter = prefixMatch ? prefixMatch[1].toUpperCase() : letter;
          const optionBody = prefixMatch ? prefixMatch[2].trim() : labelText;
          const formatted = prefixMatch ? labelText : `${letter}. ${labelText}`;

          options.push(formatted);
          optionTextsSet.add(cleanText(labelText).toLowerCase());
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

      const questionText = extractQuestionPromptFromContainer(
        container,
        groupInputs,
        optionTextsSet
      );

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
        // Nếu ancestor có thẻ cha rõ ràng hơn như fieldset hoặc .question thì ưu tiên
        const semanticParent = ancestor.closest(
          "fieldset, [class*='question'], [class*='quiz-item'], [class*='quiz-card']"
        );
        if (semanticParent && semanticParent !== document.body) {
          // Đảm bảo semanticParent không chứa nhiều câu hỏi khác nhau
          const radioNames = new Set(
            Array.from(
              semanticParent.querySelectorAll('input[type="radio"][name]')
            ).map((el) => el.name)
          );
          if (radioNames.size <= 1) {
            return semanticParent;
          }
        }
        return ancestor;
      }
      ancestor = ancestor.parentElement;
    }
    return null;
  }

  function extractQuestionPromptFromContainer(container, groupInputs, optionTextsSet) {
    // 1. Ưu tiên tìm thẻ legend, heading, hoặc class chứa title/prompt/stem/question-text
    const promptSelectors = [
      "legend",
      "[class*='question-text']",
      "[class*='question-title']",
      "[class*='prompt']",
      "[class*='stem']",
      "h1, h2, h3, h4, h5, h6",
      "p"
    ];

    for (const selector of promptSelectors) {
      const candidates = container.querySelectorAll(selector);
      for (const el of candidates) {
        // Bỏ qua nếu phần tử nằm bên trong một lựa chọn input
        if (el.querySelector('input[type="radio"], input[type="checkbox"]')) {
          continue;
        }
        const text = cleanText(el.innerText);
        if (text && text.length >= 4 && !optionTextsSet.has(text.toLowerCase())) {
          return text;
        }
      }
    }

    // 2. Fallback: clone container, xóa toàn bộ phần tử chứa lựa chọn, lấy text còn lại
    const clone = container.cloneNode(true);
    clone
      .querySelectorAll("script, style, noscript, button, input")
      .forEach((el) => el.remove());

    const lines = cleanText(clone.innerText)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => {
        if (!line) return false;
        const lower = line.toLowerCase();
        if (optionTextsSet.has(lower)) return false;
        // Loại bỏ dòng trùng phần lựa chọn sau khi bỏ tiền tố A. B. C. D.
        const stripped = lower.replace(/^[a-f]\s*[.):-]\s*/i, "");
        return !optionTextsSet.has(stripped);
      });

    if (lines.length > 0) {
      return lines[0];
    }

    // 3. Nếu câu hỏi nằm ngay ở phần tử anh em phía trước container
    if (container.previousElementSibling) {
      const prevText = cleanText(container.previousElementSibling.innerText);
      if (prevText && prevText.length >= 4) {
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

    // 1. Ưu tiên khớp ký tự lựa chọn ở đầu chuỗi (ví dụ: "B. Service Worker", "B)", "B")
    const leadingLetterMatch = cleaned.match(/^(?:đáp án\s*)?([A-F])(?:\s*[.):-]\s*|\s*$)/i);
    if (leadingLetterMatch) {
      const letter = leadingLetterMatch[1].toUpperCase();
      const byLetter = inputRefs.find((ref) => ref.letter === letter);
      if (byLetter) return byLetter;
    }

    // 2. Khớp chính xác nội dung đầy đủ hoặc phần thân lựa chọn
    const strippedAnswer = lower.replace(/^[a-f]\s*[.):-]\s*/i, "").trim();
    const exactMatch = inputRefs.find(
      (ref) => ref.fullText === lower || ref.bodyText === strippedAnswer
    );
    if (exactMatch) return exactMatch;

    // 3. Khớp chứa chuỗi (substring) khi AI rút gọn hoặc thêm chi tiết nhẹ
    if (strippedAnswer.length >= 2) {
      const partialMatch = inputRefs.find(
        (ref) =>
          (ref.bodyText.length >= 2 && strippedAnswer.includes(ref.bodyText)) ||
          ref.bodyText.includes(strippedAnswer)
      );
      if (partialMatch) return partialMatch;
    }

    return null;
  }

  /**
   * Chọn/bỏ chọn input và phát sự kiện DOM chuẩn để trang web nhận biết thay đổi.
   */
  function setInputChecked(input, shouldCheck) {
    if (!input || !document.contains(input)) return;

    if (input.checked !== shouldCheck) {
      input.click();
      if (input.checked !== shouldCheck) {
        input.checked = shouldCheck;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  }

  // =========================================================================
  // AUTO-WATCH (MutationObserver) & FLOATING WIDGET (Shadow DOM)
  // =========================================================================

  function computeQuestionsSignature(questions) {
    if (!Array.isArray(questions) || questions.length === 0) return "";
    return questions
      .map((q) => normalizeForDedupe(q.question) + "|" + (q.options || []).length)
      .join(";;");
  }

  function cacheResults(results) {
    if (!Array.isArray(results)) return;
    results.forEach((item) => {
      const key = normalizeForDedupe(item.question || "");
      if (key) {
        resultCache.set(key, item);
      }
    });
  }

  function startMutationWatcher() {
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
      }, 700);
    });

    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden"]
    });
  }

  function stopWatchMode(updateStorage = true) {
    isWatchActive = false;
    lastScannedSignature = "";
    clearTimeout(mutationDebounceTimer);
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    clearHighlights();
    unmountFloatingWidget();

    if (updateStorage) {
      chrome.storage.local.set({ isScanActive: false }).catch(() => {});
      chrome.runtime.sendMessage({ action: "CANCEL_ANALYSIS" }).catch(() => {});
    }
  }

  async function scanAndAnalyzeCurrentPage(forceRescan = false) {
    if (!isWatchActive || isAnalyzingInContent) return;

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
      const key = normalizeForDedupe(q.question);
      if (!forceRescan && resultCache.has(key)) {
        const cached = resultCache.get(key);
        cachedMap.set(q.id, {
          ...cached,
          id: q.id,
          question: q.question
        });
      } else {
        uncachedQuestions.push(q);
      }
    });

    if (uncachedQuestions.length === 0) {
      const merged = questions.map((q) => cachedMap.get(q.id));
      currentWidgetResults = merged;
      renderWidgetResults(merged);
      setWidgetStatus(`Đã tải nhanh ${merged.length} câu (từ bộ nhớ đệm)`, "active");
      chrome.storage.local.set({ lastResults: merged }).catch(() => {});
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
        questions: uncachedQuestions
      });

      if (!isWatchActive) return;

      if (!response || !response.success) {
        throw new Error(response?.error || "Không thể phân tích câu hỏi.");
      }

      const freshResults = response.results || [];
      cacheResults(freshResults);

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
      setWidgetStatus(`Đã phân tích ${merged.length} câu hỏi`, "active");
      chrome.storage.local.set({ lastResults: merged }).catch(() => {});
    } catch (err) {
      if (isWatchActive) {
        setWidgetStatus(err.message || "Lỗi khi phân tích câu hỏi.", "error");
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
        <div class="header">
          <div class="title-wrap">
            <span id="qsaDot" class="dot"></span>
            <span>Quiz Study Assistant</span>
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
