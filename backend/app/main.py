import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from .api import errors, routes, wagon_routes, workers
from .auth import bootstrap_first_admin
from .db.database import engine, init_db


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


app = FastAPI(title="Журнал вагонов", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1500)
app.add_exception_handler(HTTPException, errors.http_exception_handler)
app.add_exception_handler(RequestValidationError, errors.validation_exception_handler)
app.add_exception_handler(Exception, errors.unhandled_exception_handler)
app.include_router(routes.router)
app.include_router(wagon_routes.router)
app.mount(
    "/",
    StaticFiles(directory=Path(__file__).resolve().parents[2] / "frontend", html=True),
)
