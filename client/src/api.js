export class ApiRequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createApi(getToken) {
  async function request(path, { method = "GET", body, headers = {} } = {}) {
    const token = getToken();
    const response = await fetch(`/api${path}`, {
      method,
      body,
      headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (response.status === 204) return null;
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiRequestError(response.status, payload.error?.code ?? "http_error", payload.error?.message ?? `HTTP ${response.status}`);
    }
    return payload;
  }

  return {
    login: (email, password) => request("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
    logout: () => request("/auth/logout", { method: "POST" }),
    listImports: (params) => request(`/imports?${new URLSearchParams(params)}`),
    uploadImport: (file) => request("/imports", {
      method: "POST",
      headers: { "content-type": "text/csv", "x-file-name": file.name },
      body: file,
    }),
    summary: (params) => request(`/reports/summary?${new URLSearchParams(params)}`),
  };
}
