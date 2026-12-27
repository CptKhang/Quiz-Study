const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const GEMINI_MODEL_INFO_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`;
const MAX_RETRY_503 = 2;
const BATCH_SIZE = 25;
const IMAGE_BATCH_SIZE = 5;
const BATCH_DELAY_MS = 1200;

// Hạn mức chuẩn gói Free Tier của Gemini 3.5 Flash Lite
const FREE_TIER_LIMITS = {
  rpm: 15,
  tpm: 250000,
  rpd: 500
};

let currentAbortController = null;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.action) return;

  if (message.action === "CANCEL_ANALYSIS") {
    if (currentAbortController) {
      currentAbortController.abort();
      currentAbortController = null;
    }
    sendResponse({ success: true });
    return true;
  }

  if (message.action === "VALIDATE_API_KEY") {
    validateApiKey(message.apiKey)
      .then((info) => sendResponse({ success: true, ...info }))
      .catch((err) => {
        sendResponse({
          success: false,
          error: err.message || "Không thể kiểm tra API Key."
        });
      });
    return true;
  }

  if (message.action === "GET_USAGE_STATS") {
    getUsageStats(message.apiKey)
      .then((stats) => sendResponse({ success: true, stats }))
      .catch((err) => {
        sendResponse({
          success: false,
          error: err.message || "Không thể đọc thống kê hạn mức."
        });
      });
    return true;
  }

  if (message.action === "RESET_USAGE_STATS") {
    resetUsageStats(message.apiKey)
      .then((stats) => sendResponse({ success: true, stats }))
      .catch((err) => {
        sendResponse({
          success: false,
          error: err.message || "Không thể đặt lại bộ đếm."
        });
      });
    return true;
  }

  if (message.action === "ANALYZE_SCREENSHOT") {
    handleAnalyzeScreenshot()
      .then((results) => sendResponse({ success: true, results }))
      .catch((err) => {
        sendResponse({
          success: false,
          error: err.message || "Không thể phân tích ảnh chụp màn hình bằng Gemini AI."
        });
      });
    return true;
  }

  if (message.action === "ANALYZE_QUESTIONS") {
    const targetTabId = message.tabId || _sender?.tab?.id || null;
    handleAnalyzeQuestions(message.questions, message.mode)
      .then(async (results) => {
        // Lưu kết quả trực tiếp tại background để không bị mất nếu người dùng đóng Popup giữa chừng
        await chrome.storage.local.set({ lastResults: results });
        if (targetTabId && !message.fromContent) {
          chrome.tabs
            .sendMessage(targetTabId, {
              action: "UPDATE_WIDGET_RESULTS",
              results
            })
            .catch(() => {});
        }
        sendResponse({ success: true, results });
      })
      .catch((err) => {
        const errMsg = err.message || "Không thể phân tích câu hỏi bằng Gemini API.";
        if (
          targetTabId &&
          !message.fromContent &&
          !errMsg.includes("Đã dừng quá trình phân tích")
        ) {
          chrome.tabs
            .sendMessage(targetTabId, {
              action: "UPDATE_WIDGET_ERROR",
              error: errMsg
            })
            .catch(() => {});
        }
        sendResponse({
          success: false,
          error: errMsg
        });
      });

    // Giữ kênh message mở cho xử lý bất đồng bộ
    return true;
  }
});

async function handleAnalyzeQuestions(questions, mode = "standard") {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("Không có câu hỏi nào để phân tích.");
  }

  const { geminiApiKey } = await chrome.storage.local.get("geminiApiKey");
  const apiKey = (geminiApiKey || "").trim();

  if (!apiKey) {
    throw new Error(
      "Thiếu Gemini API Key. Vui lòng nhập API Key trong giao diện tiện ích."
    );
  }

  // Hủy request cũ nếu vẫn đang chạy
  if (currentAbortController) {
    currentAbortController.abort();
  }
  currentAbortController = new AbortController();
  const signal = currentAbortController.signal;

  const allResults = [];
  const hasAnyImages = questions.some(
    (q) => Array.isArray(q.images) && q.images.length > 0
  );
  const effectiveBatchSize = hasAnyImages ? IMAGE_BATCH_SIZE : BATCH_SIZE;

  try {
    // Chia nhỏ thành từng lô (25 câu text hoặc 5 câu có ảnh) để tiết kiệm quota và giữ payload gọn nhẹ
    for (let start = 0; start < questions.length; start += effectiveBatchSize) {
      if (start > 0) {
        await sleep(BATCH_DELAY_MS, signal);
      }
      const batch = questions.slice(start, start + effectiveBatchSize);
      const batchResults = await analyzeBatch(batch, apiKey, signal, mode);
      allResults.push(...batchResults);
    }
  } finally {
    currentAbortController = null;
  }

  return allResults;
}

async function analyzeBatch(batchQuestions, apiKey, signal, mode = "standard") {
  const parts = await buildMultimodalParts(batchQuestions, mode, signal);

  const requestBody = {
    contents: [
      {
        role: "user",
        parts
      }
    ],
    generationConfig: {
      temperature: 0.0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          results: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "INTEGER" },
                correctAnswer: { type: "STRING" },
                explanation: { type: "STRING" }
              },
              required: ["id", "correctAnswer", "explanation"]
            }
          }
        },
        required: ["results"]
      }
    }
  };

  let response;
  try {
    for (let attempt = 0; attempt <= MAX_RETRY_503; attempt++) {
      response = await fetch(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(requestBody),
        signal
      });

      if (response.status !== 503 || attempt === MAX_RETRY_503) {
        break;
      }

      // Chờ ngắn trước khi tự động thử lại khi máy chủ quá tải tạm thời
      await sleep((attempt + 1) * 1500, signal);
    }
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("Đã dừng quá trình phân tích.");
    }
    throw new Error(
      "Lỗi kết nối mạng tới Gemini API. Vui lòng kiểm tra kết nối Internet của bạn."
    );
  }

  if (!response.ok) {
    let apiErrorMsg = "";
    try {
      const errData = await response.json();
      apiErrorMsg = errData?.error?.message || "";
    } catch (_) {
      // Không parse được body lỗi
    }

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new Error(
        `API Key không hợp lệ hoặc không có quyền truy cập (HTTP ${response.status}).${
          apiErrorMsg ? " Chi tiết: " + apiErrorMsg : ""
        }`
      );
    }

    if (response.status === 429) {
      throw new Error(
        `Bạn đã vượt quá giới hạn lượt gọi Gemini API (HTTP 429). Vui lòng đợi khoảng 1 phút rồi thử lại (hoặc kiểm tra hạn mức ngày trên Google AI Studio).${
          apiErrorMsg ? " Chi tiết: " + apiErrorMsg : ""
        }`
      );
    }

    if (response.status === 503) {
      throw new Error(
        "Máy chủ Gemini AI đang quá tải tạm thời (HTTP 503). Tiện ích đã tự thử lại nhưng vẫn bận, vui lòng đợi vài giây rồi bấm Start lại."
      );
    }

    throw new Error(
      `Lỗi từ máy chủ Gemini API (HTTP ${response.status}).${
        apiErrorMsg ? " " + apiErrorMsg : ""
      }`
    );
  }

  const data = await response.json();

  // Ghi nhận lượt gọi và số token thực tế từ usageMetadata
  const usage = data?.usageMetadata || {};
  const inputTokens = Number(usage.promptTokenCount) || 0;
  const outputTokens = Number(usage.candidatesTokenCount) || 0;
  await recordUsage(apiKey, inputTokens, outputTokens);

  const candidate = data?.candidates?.[0];
  const rawText = candidate?.content?.parts?.[0]?.text || "";

  if (!rawText) {
    throw new Error("Gemini API không trả về nội dung phân tích. Vui lòng thử lại.");
  }

  return parseGeminiResponse(rawText, batchQuestions);
}

/**
 * Chụp màn hình vùng đang hiển thị của tab hiện tại và gửi sang Gemini Vision để đọc & giải câu hỏi.
 */
async function handleAnalyzeScreenshot() {
  const { geminiApiKey } = await chrome.storage.local.get("geminiApiKey");
  const apiKey = (geminiApiKey || "").trim();

  if (!apiKey) {
    throw new Error(
      "Thiếu Gemini API Key. Vui lòng nhập API Key trong giao diện tiện ích."
    );
  }

  let dataUrl;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(null, {
      format: "jpeg",
      quality: 85
    });
  } catch (err) {
    throw new Error(
      "Không thể chụp màn hình tab hiện tại. Hãy đảm bảo bạn đang mở một trang web hợp lệ (không phải trang chrome://)."
    );
  }

  const match = String(dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    throw new Error("Dữ liệu ảnh chụp màn hình không hợp lệ.");
  }

  if (currentAbortController) {
    currentAbortController.abort();
  }
  currentAbortController = new AbortController();
  const signal = currentAbortController.signal;

  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: [
              "Hãy quan sát ảnh chụp màn hình sau. Tìm TẤT CẢ các câu hỏi trắc nghiệm đang hiển thị trong ảnh (kể cả câu hỏi dạng hình ảnh, sơ đồ, biểu đồ hoặc công thức toán học).",
              "Với mỗi câu hỏi, trích xuất ngắn gọn nội dung câu hỏi, chọn đáp án đúng nhất và giải thích ngắn gọn (1-2 câu) bằng tiếng Việt.",
              "Nếu trong ảnh KHÔNG có câu hỏi trắc nghiệm nào, trả về mảng results rỗng []."
            ].join("\n")
          },
          {
            inlineData: {
              mimeType: match[1],
              data: match[2]
            }
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          results: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "INTEGER" },
                question: { type: "STRING" },
                correctAnswer: { type: "STRING" },
                explanation: { type: "STRING" }
              },
              required: ["id", "question", "correctAnswer", "explanation"]
            }
          }
        },
        required: ["results"]
      }
    }
  };

  let response;
  try {
    for (let attempt = 0; attempt <= MAX_RETRY_503; attempt++) {
      response = await fetch(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal
      });

      if (response.status !== 503 || attempt === MAX_RETRY_503) {
        break;
      }
      await sleep((attempt + 1) * 1500, signal);
    }
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("Đã dừng quá trình phân tích.");
    }
    throw new Error(
      "Lỗi kết nối mạng tới Gemini API. Vui lòng kiểm tra kết nối Internet của bạn."
    );
  } finally {
    currentAbortController = null;
  }

  if (!response.ok) {
    let apiErrorMsg = "";
    try {
      const errData = await response.json();
      apiErrorMsg = errData?.error?.message || "";
    } catch (_) {}

    if (response.status === 429) {
      throw new Error(
        `Bạn đã vượt quá giới hạn lượt gọi Gemini API (HTTP 429).${
          apiErrorMsg ? " Chi tiết: " + apiErrorMsg : ""
        }`
      );
    }
    if (response.status === 503) {
      throw new Error(
        "Máy chủ Gemini AI đang quá tải tạm thời (HTTP 503). Vui lòng thử lại sau vài giây."
      );
    }
    throw new Error(
      `Lỗi từ máy chủ Gemini API (HTTP ${response.status}).${
        apiErrorMsg ? " " + apiErrorMsg : ""
      }`
    );
  }

  const data = await response.json();
  const usage = data?.usageMetadata || {};
  await recordUsage(
    apiKey,
    Number(usage.promptTokenCount) || 0,
    Number(usage.candidatesTokenCount) || 0
  );

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!rawText) {
    throw new Error("Gemini Vision không trả về kết quả. Vui lòng thử lại.");
  }

  return parseGeminiResponse(rawText, [], true);
}

async function fetchImageAsBase64(url, signal) {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "image/jpeg";
    if (!contentType.startsWith("image/")) return null;
    const buffer = await res.arrayBuffer();
    // Giới hạn kích thước ảnh tối đa 4MB để tránh lỗi payload
    if (buffer.byteLength > 4 * 1024 * 1024) return null;

    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return {
      mimeType: contentType.split(";")[0].trim(),
      data: btoa(binary)
    };
  } catch (_) {
    return null;
  }
}

async function buildMultimodalParts(questions, mode, signal) {
  const hasImages = questions.some(
    (q) => Array.isArray(q.images) && q.images.length > 0
  );

  if (!hasImages) {
    const prompt =
      mode === "kahoot"
        ? buildKahootFastPrompt(questions)
        : buildPrompt(questions);
    return [{ text: prompt }];
  }

  const intro =
    mode === "kahoot"
      ? [
          "Chọn đáp án đúng nhất thật nhanh cho các câu hỏi trắc nghiệm sau (có kèm hình ảnh minh họa/đề bài). Giải thích cực ngắn gọn tối đa 1 câu (dưới 15 từ) bằng tiếng Việt.",
          "Trả về JSON theo schema: id (số nguyên giữ nguyên), correctAnswer (bắt đầu bằng ký tự lựa chọn nếu có, ví dụ 'B. Sao Mộc'), explanation (cực ngắn)."
        ].join("\n")
      : [
          "Bạn là một trợ lý học tập thông minh. Hãy quan sát kỹ cả nội dung chữ lẫn hình ảnh đính kèm của từng câu hỏi trắc nghiệm sau đây, chọn đáp án đúng nhất và giải thích thật ngắn gọn (1-2 câu) bằng tiếng Việt dễ hiểu.",
          "Quy tắc cho từng phần tử trong mảng results:",
          "- id: giữ nguyên số ID của câu hỏi.",
          "- correctAnswer: bắt đầu bằng ký tự lựa chọn nếu có (ví dụ: 'B. Hà Nội'; nếu chọn nhiều đáp án thì cách nhau bằng dấu phẩy).",
          "- explanation: giải thích ngắn gọn bằng tiếng Việt."
        ].join("\n");

  const parts = [{ text: intro }];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const opts = (q.options || []).map((opt) => `  - ${opt}`).join("\n");
    parts.push({
      text: `\nID ${q.id || i + 1}: ${q.question}\nCác lựa chọn:\n${opts}`
    });

    const imgs = Array.isArray(q.images) ? q.images : [];
    for (const img of imgs) {
      if (img.base64 && img.mimeType) {
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.base64
          }
        });
      } else if (img.url) {
        const fetched = await fetchImageAsBase64(img.url, signal);
        if (fetched) {
          parts.push({ inlineData: fetched });
        }
      }
    }
  }

  return parts;
}

// =========================================================================
// KIỂM TRA API KEY & THEO DÕI HẠN MỨC (RPM / TPM / RPD)
// =========================================================================

function getApiKeyId(apiKey) {
  const key = (apiKey || "").trim();
  if (!key) return "default";
  // Tạo định danh ngắn không lưu toàn bộ khóa làm key object
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return `k_${hash.toString(36)}_${key.slice(-4)}`;
}

function getQuotaDayKey(nowMs = Date.now()) {
  // Mốc reset ngày của Google AI Studio là 00:00 UTC-8 (~15:00 giờ Việt Nam)
  const utcMinus8 = new Date(nowMs - 8 * 60 * 60 * 1000);
  return utcMinus8.toISOString().slice(0, 10);
}

async function resolveActiveApiKey(providedKey) {
  if (providedKey && providedKey.trim()) {
    return providedKey.trim();
  }
  const { geminiApiKey } = await chrome.storage.local.get("geminiApiKey");
  return (geminiApiKey || "").trim();
}

async function validateApiKey(rawKey) {
  const apiKey = (rawKey || "").trim();
  if (!apiKey) {
    throw new Error("Vui lòng nhập Gemini API Key.");
  }

  let response;
  try {
    // Gọi endpoint lấy thông tin model (miễn phí, không tốn quota generateContent)
    response = await fetch(
      `${GEMINI_MODEL_INFO_ENDPOINT}?key=${encodeURIComponent(apiKey)}`,
      { method: "GET" }
    );
  } catch (_) {
    throw new Error("Không thể kết nối mạng để kiểm tra API Key.");
  }

  if (response.ok) {
    const modelData = await response.json();
    const displayName = modelData?.displayName || GEMINI_MODEL;
    const keyStatus = {
      valid: true,
      modelName: displayName,
      checkedAt: Date.now()
    };
    await chrome.storage.local.set({ apiKeyStatus: keyStatus });
    return { valid: true, modelName: displayName };
  }

  let errMsg = "";
  try {
    const errData = await response.json();
    errMsg = errData?.error?.message || "";
  } catch (_) {}

  const keyStatus = {
    valid: false,
    error: errMsg || `HTTP ${response.status}`,
    checkedAt: Date.now()
  };
  await chrome.storage.local.set({ apiKeyStatus: keyStatus });

  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new Error(
      `API Key không hợp lệ hoặc bị từ chối (HTTP ${response.status}).`
    );
  }

  throw new Error(
    `Không thể xác thực API Key (HTTP ${response.status}).${errMsg ? " " + errMsg : ""}`
  );
}

async function recordUsage(apiKey, inputTokens, outputTokens) {
  const keyId = getApiKeyId(apiKey);
  const now = Date.now();
  const todayKey = getQuotaDayKey(now);
  const oneMinuteAgo = now - 60 * 1000;

  const { apiUsageByKey = {} } = await chrome.storage.local.get("apiUsageByKey");
  const entry = apiUsageByKey[keyId] || {};

  const isSameDay = entry.dayKey === todayKey;
  const rpdCount = (isSameDay ? entry.rpdCount || 0 : 0) + 1;
  const inputTokensToday = (isSameDay ? entry.inputTokensToday || 0 : 0) + inputTokens;
  const outputTokensToday = (isSameDay ? entry.outputTokensToday || 0 : 0) + outputTokens;

  const recentRequests = Array.isArray(entry.recentRequests)
    ? entry.recentRequests.filter((r) => r && r.ts >= oneMinuteAgo)
    : [];

  recentRequests.push({
    ts: now,
    tokens: inputTokens + outputTokens
  });

  apiUsageByKey[keyId] = {
    dayKey: todayKey,
    rpdCount,
    inputTokensToday,
    outputTokensToday,
    recentRequests
  };

  await chrome.storage.local.set({ apiUsageByKey });
}

async function getUsageStats(providedKey) {
  const apiKey = await resolveActiveApiKey(providedKey);
  const keyId = getApiKeyId(apiKey);
  const now = Date.now();
  const todayKey = getQuotaDayKey(now);
  const oneMinuteAgo = now - 60 * 1000;

  const { apiUsageByKey = {} } = await chrome.storage.local.get("apiUsageByKey");
  const entry = apiUsageByKey[keyId];

  if (!entry) {
    return buildStatsPayload(todayKey, 0, 0, 0, 0, 0, Boolean(apiKey));
  }

  const isSameDay = entry.dayKey === todayKey;
  const rpdCount = isSameDay ? entry.rpdCount || 0 : 0;
  const inputTokensToday = isSameDay ? entry.inputTokensToday || 0 : 0;
  const outputTokensToday = isSameDay ? entry.outputTokensToday || 0 : 0;

  const recentRequests = Array.isArray(entry.recentRequests)
    ? entry.recentRequests.filter((r) => r && r.ts >= oneMinuteAgo)
    : [];

  const rpmCount = recentRequests.length;
  const tpmCount = recentRequests.reduce((sum, r) => sum + (Number(r.tokens) || 0), 0);

  return buildStatsPayload(
    todayKey,
    rpmCount,
    tpmCount,
    rpdCount,
    inputTokensToday,
    outputTokensToday,
    Boolean(apiKey)
  );
}

async function resetUsageStats(providedKey) {
  const apiKey = await resolveActiveApiKey(providedKey);
  const keyId = getApiKeyId(apiKey);
  const todayKey = getQuotaDayKey(Date.now());

  const { apiUsageByKey = {} } = await chrome.storage.local.get("apiUsageByKey");
  delete apiUsageByKey[keyId];
  await chrome.storage.local.set({ apiUsageByKey });

  return buildStatsPayload(todayKey, 0, 0, 0, 0, 0, Boolean(apiKey));
}

function buildStatsPayload(
  dayKey,
  rpmCount,
  tpmCount,
  rpdCount,
  inputTokensToday,
  outputTokensToday,
  hasKey
) {
  return {
    hasKey,
    model: GEMINI_MODEL,
    dayKey,
    rpmCount,
    rpmLimit: FREE_TIER_LIMITS.rpm,
    tpmCount,
    tpmLimit: FREE_TIER_LIMITS.tpm,
    rpdCount,
    rpdLimit: FREE_TIER_LIMITS.rpd,
    rpdRemaining: Math.max(0, FREE_TIER_LIMITS.rpd - rpdCount),
    inputTokensToday,
    outputTokensToday
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function buildKahootFastPrompt(questions) {
  const formattedQuestions = questions
    .map((q, index) => {
      const opts = (q.options || []).map((opt) => `  - ${opt}`).join("\n");
      return `ID ${q.id || index + 1}: ${q.question}\nCác lựa chọn:\n${opts}`;
    })
    .join("\n\n");

  return [
    "Chọn đáp án đúng nhất thật nhanh cho câu hỏi trắc nghiệm sau. Giải thích cực ngắn gọn tối đa 1 câu (dưới 15 từ) bằng tiếng Việt.",
    "Trả về JSON theo schema: id (số nguyên giữ nguyên), correctAnswer (bắt đầu bằng ký tự lựa chọn nếu có, ví dụ 'B. Sao Mộc'), explanation (cực ngắn).",
    "",
    formattedQuestions
  ].join("\n");
}

function buildPrompt(questions) {
  const formattedQuestions = questions
    .map((q, index) => {
      const opts = (q.options || []).map((opt) => `  - ${opt}`).join("\n");
      return `ID ${q.id || index + 1}: ${q.question}\nCác lựa chọn:\n${opts}`;
    })
    .join("\n\n");

  return [
    "Bạn là một trợ lý học tập thông minh. Hãy phân tích từng câu hỏi trắc nghiệm sau đây, chọn đáp án đúng nhất và giải thích thật ngắn gọn (1-2 câu) bằng tiếng Việt dễ hiểu.",
    "",
    "Quy tắc cho từng phần tử trong mảng results:",
    "- id: giữ nguyên số ID của câu hỏi.",
    "- correctAnswer: bắt đầu bằng ký tự lựa chọn nếu có (ví dụ: 'B. Hà Nội'; nếu câu chọn nhiều đáp án thì cách nhau bằng dấu phẩy, ví dụ: 'A. HTTP, B. HTTPS').",
    "- explanation: giải thích ngắn gọn bằng tiếng Việt.",
    "",
    "Danh sách câu hỏi cần phân tích:",
    formattedQuestions
  ].join("\n");
}

function parseGeminiResponse(rawText, originalQuestions, allowEmpty = false) {
  // Loại bỏ markdown code fence nếu có và trích khối JSON chính
  let cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      "Không thể đọc định dạng phản hồi từ Gemini AI. Vui lòng thử quét lại."
    );
  }

  const items = Array.isArray(parsed) ? parsed : parsed?.results;
  if (!Array.isArray(items)) {
    throw new Error("Phản hồi từ Gemini AI không chứa danh sách kết quả hợp lệ.");
  }

  if (items.length === 0) {
    if (allowEmpty) return [];
    throw new Error("Phản hồi từ Gemini AI không chứa danh sách kết quả hợp lệ.");
  }

  return items.map((item, index) => {
    const matchedQ =
      originalQuestions.find((q) => q.id === Number(item.id)) ||
      originalQuestions[index];
    return {
      id: matchedQ?.id || item.id || index + 1,
      question: matchedQ?.question || item.question || `Câu hỏi ${index + 1}`,
      correctAnswer: item.correctAnswer || "Chưa xác định",
      explanation: item.explanation || "Không có giải thích chi tiết."
    };
  });
}
