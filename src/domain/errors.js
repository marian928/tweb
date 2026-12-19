export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const badRequest = (code, message, details) => new ApiError(400, code, message, details);
export const unauthorized = () => new ApiError(401, "authentication_required", "Bearer authentication required");
export const forbidden = () => new ApiError(403, "forbidden", "Insufficient access");
export const notFound = (what = "resource") => new ApiError(404, `${what}_not_found`, `${what[0].toUpperCase()}${what.slice(1)} not found`);
export const conflict = (code, message) => new ApiError(409, code, message);
export const payloadTooLarge = (message) => new ApiError(413, "payload_too_large", message);
export const unsupportedMedia = (message) => new ApiError(415, "unsupported_media_type", message);
