"""Domain exceptions raised by backend services and mapped at the HTTP seam."""

from __future__ import annotations


class ServiceError(Exception):
    """Base class for domain errors with a semantic HTTP status code."""

    default_status_code: int = 500

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = (
            status_code if status_code is not None else self.default_status_code
        )


class ValidationError(ServiceError):
    default_status_code = 400


class ForbiddenError(ServiceError):
    default_status_code = 403


class NotFoundError(ServiceError):
    default_status_code = 404


class ConflictError(ServiceError):
    default_status_code = 409


class PayloadTooLargeError(ServiceError):
    default_status_code = 413


class UnsupportedMediaTypeError(ServiceError):
    default_status_code = 415


class UnprocessableError(ServiceError):
    default_status_code = 422


class UpstreamServiceError(ServiceError):
    default_status_code = 503
