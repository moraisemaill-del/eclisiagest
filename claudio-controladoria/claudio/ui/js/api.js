// Cliente da API local. O cabeçalho x-claudio-client identifica o botão da interface como origem.

export class ApiError extends Error {
  constructor(status, code, message, body) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function call(method, path, body) {
  const options = { method, headers: { "x-claudio-client": "ui" }, credentials: "same-origin" };
  if (body instanceof Blob) {
    options.headers["content-type"] = "application/octet-stream";
    options.body = body;
  } else if (body !== undefined) {
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new ApiError(0, "offline", "Sem conexão com o serviço local do Cláudio.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.detail || {};
    const message = typeof detail === "string" ? detail : detail.message
      || (Array.isArray(detail) ? "Dados inválidos." : `Erro ${response.status}.`);
    throw new ApiError(response.status, detail.code || "error", message, data);
  }
  return data;
}

export const api = {
  get: (path) => call("GET", path),
  post: (path, body) => call("POST", path, body),
  put: (path, body) => call("PUT", path, body),
};
