import logging
from contextlib import asynccontextmanager
from pathlib import Path
from time import perf_counter

from fastapi import FastAPI, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from .api import errors, plan_routes, routes, wagon_routes, workers
from .api.routes import CsrfGuard
from .auth import bootstrap_first_admin
from .db.database import engine, init_db, slow_ms


@asynccontextmanager
async def lifespan(app):
    init_db()
    logging.getLogger("uvicorn.error").info("Journal database %s", engine.dialect.name)
    await bootstrap_first_admin()
    try:
        async with workers.shared_events():
            yield
    finally:
        engine.dispose()


class RequestTiming:
    def __init__(self, app):
        self.app = app
        self.last_warning = {}

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            return await self.app(scope, receive, send)
        start = perf_counter()

        async def timed(message):
            if message["type"] == "http.response.start":
                ms = (perf_counter() - start) * 1000
                message.setdefault("headers", []).append(
                    (b"server-timing", f"app;dur={ms:.1f}".encode())
                )
                route = getattr(scope.get("route"), "path", "unknown")
                key = scope["method"], route
                if (
                    slow_ms > 0
                    and ms >= slow_ms
                    and start - self.last_warning.get(key, -10) >= 10
                ):
                    self.last_warning[key] = start
                    logging.getLogger("uvicorn.error").warning(
                        "Slow API %s %s %.1f ms",
                        scope["method"],
                        route,
                        ms,
                    )
            await send(message)

        return await self.app(scope, receive, timed)


class FrontendFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        # Unhashed modules must be revalidated after each deployment.
        response.headers["Cache-Control"] = "no-cache"
        return response


app = FastAPI(title="Журнал вагонов", lifespan=lifespan)


@app.middleware("http")
async def security_headers(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "same-origin")
    return response


app.add_middleware(RequestTiming)
app.add_middleware(CsrfGuard)
app.add_middleware(GZipMiddleware, minimum_size=1500)
app.add_exception_handler(HTTPException, errors.http_exception_handler)
app.add_exception_handler(RequestValidationError, errors.validation_exception_handler)
app.add_exception_handler(Exception, errors.unhandled_exception_handler)
app.include_router(routes.router)
app.include_router(wagon_routes.router)
app.include_router(plan_routes.router)
app.mount(
    "/",
    FrontendFiles(
        directory=Path(__file__).resolve().parents[2] / "frontend", html=True
    ),
)
