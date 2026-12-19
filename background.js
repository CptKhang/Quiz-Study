const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const MAX_RETRY_503 = 2;
const BATCH_SIZE = 10;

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

  if (message.action === "ANALYZE_QUESTIONS") {
    handleAnalyzeQuestions(message.questions)
      .then((results) => sendResponse({ success: true, results }))
      .catch((err) => {
        sendResponse({
          success: false,
          error: err.message || "Không thể phân tích câu hỏi bằng Gemini API."
        });
      });

    // Giữ kênh message mở cho xử lý bất đồng bộ
    return true;
  }
});

async function handleAnalyzeQuestions(questions) {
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

  try {
    // Chia nhỏ thành từng lô (batch) để tránh bị cắt cụt JSON khi có nhiều câu hỏi (ví dụ 50 câu)
    for (let start = 0; start < questions.length; start += BATCH_SIZE) {
      const batch = questions.slice(start, start + BATCH_SIZE);
      const batchResults = await analyzeBatch(batch, apiKey, signal);
      allResults.push(...batchResults);
    }
  } finally {
    currentAbortController = null;
  }

  return allResults;
}

async function analyzeBatch(batchQuestions, apiKey, signal) {
  const prompt = buildPrompt(batchQuestions);

  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [{ text: prompt }]
      }
    ],
    generationConfig: {
      temperature: 0.2,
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
        "Bạn đã vượt quá giới hạn lượt gọi Gemini API (HTTP 429). Vui lòng thử lại sau ít phút."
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
  const candidate = data?.candidates?.[0];
  const rawText = candidate?.content?.parts?.[0]?.text || "";

  if (!rawText) {
    throw new Error("Gemini API không trả về nội dung phân tích. Vui lòng thử lại.");
  }

  return parseGeminiResponse(rawText, batchQuestions);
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

function parseGeminiResponse(rawText, originalQuestions) {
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
  if (!Array.isArray(items) || items.length === 0) {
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
