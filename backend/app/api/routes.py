import asyncio
import os
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from backend.app.api.errors import api_error, error_payload
from backend.app.auth import (
    USER_ROLE_ADMIN,
    USER_ROLE_EDITOR,
    check_login_rate_limit,
    clear_session_cookie,
    create_session,
    get_auth_context,
    get_current_user,
    hash_password,
    note_failed_login,
    require_admin_user,
    reset_login_attempts,
    set_session_cookie,
    verify_password,
)
from backend.app.db.database import (
    activity_logs_collection,
    sessions_collection,
    users_collection,
)
from fastapi.responses import JSONResponse

router = APIRouter(prefix="/api")
YEKATERINBURG_TZ = timezone(timedelta(hours=5))

TRUST_PROXY = os.getenv("TRUST_PROXY", "false").lower() == "true"
ALLOWED_ORIGINS = {
    origin.strip().rstrip("/")
    for origin in os.getenv("ALLOWED_ORIGINS", "").split(",")
    if origin.strip()
}


def now_yekaterinburg():
    return datetime.now(YEKATERINBURG_TZ)


def client_ip(request: Request) -> str:
    """Реальный IP клиента. X-Forwarded-For принимается только за доверенным прокси."""
    if TRUST_PROXY:
        forwarded_for = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
        if forwarded_for:
            return forwarded_for
    return request.client.host if request.client else "unknown"


class CsrfGuard:
    """ASGI-middleware: проверяет Origin для API-мутаций (защита от CSRF).

    Браузер всегда отправляет Origin на POST/PUT/PATCH/DELETE; запросы без
    Origin (curl, мобильные клиенты, тесты) пропускаются.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope["type"] == "http"
            and scope.get("method") in ("POST", "PUT", "PATCH", "DELETE")
            and scope.get("path", "").startswith("/api/")
        ):
            headers = {
                k.decode("latin-1").lower(): v.decode("latin-1")
                for k, v in scope.get("headers", [])
            }
            host = headers.get("host", "")
            origin = (headers.get("origin") or headers.get("referer") or "").strip()
            if origin:
                if ALLOWED_ORIGINS:
                    allowed = origin.rstrip("/") in ALLOWED_ORIGINS
                else:
                    allowed = origin.startswith(f"http://{host}") or origin.startswith(
                        f"https://{host}"
                    )
                if not allowed:
                    response = JSONResponse(
                        status_code=403,
                        content=error_payload(
                            "ACCESS_DENIED", "Origin не совпадает с сайтом"
                        ),
                    )
                    return await response(scope, receive, send)
        await self.app(scope, receive, send)


def get_request_actor(request: Request):
    ip_address = client_ip(request) or "unknown"

    return {
        "ip": ip_address,
        "device_name": request.headers.get("x-device-name") or "unknown",
        "user_agent": request.headers.get("user-agent") or "unknown",
    }


async def write_audit_log(
    request: Request, action: str, payload: dict, current_user: Optional[dict] = None
):
    actor = get_request_actor(request)
    if current_user:
        actor["user_id"] = current_user.get("id")
        actor["username"] = current_user.get("username")
        actor["role"] = current_user.get("role")

    created_at = datetime.now(timezone.utc)

    entry = {
        "timestamp": now_yekaterinburg().isoformat(),
        "created_at": created_at,
        "action": action,
        "actor": actor,
        "payload": payload,
    }

    await activity_logs_collection.insert_one(entry)


class AuthCredentials(BaseModel):
    username: str
    password: str


class CreateUserPayload(AuthCredentials):
    role: str = USER_ROLE_EDITOR
    is_active: bool = True


class UserUpdatePayload(BaseModel):
    username: Optional[str] = None
    role: Optional[str] = None
    is_active: Optional[bool] = None


class UserPasswordUpdatePayload(BaseModel):
    new_password: str


def serialize_user(user: dict):
    return {
        "id": user["_id"],
        "username": user["username"],
        "role": user.get("role", USER_ROLE_EDITOR),
        "created_at": user.get("created_at"),
        "updated_at": user.get("updated_at"),
        "is_active": user.get("is_active", True),
    }


def serialize_activity_log(log: dict):
    return {
        "id": str(log.get("_id")),
        "timestamp": log.get("timestamp"),
        "created_at": log.get("created_at"),
        "action": log.get("action"),
        "actor": log.get("actor", {}),
        "payload": log.get("payload", {}),
    }


@router.post("/auth/register")
async def register(
    request: Request,
    payload: CreateUserPayload,
    current_user=Depends(require_admin_user),
):
    username = (payload.username or "").strip()
    password = payload.password or ""
    role = (payload.role or USER_ROLE_EDITOR).strip().lower()

    if len(username) < 3:
        raise HTTPException(
            status_code=400,
            detail="Имя пользователя должно содержать минимум 3 символа",
        )
    if len(password) < 6:
        raise HTTPException(
            status_code=400, detail="Пароль должен содержать минимум 6 символов"
        )
    if role not in {USER_ROLE_EDITOR, USER_ROLE_ADMIN}:
        raise HTTPException(status_code=400, detail="Недопустимая роль пользователя")

    username_lower = username.lower()
    existing_user = await users_collection.find_one({"username_lower": username_lower})
    if existing_user:
        raise HTTPException(
            status_code=400, detail="Пользователь с таким именем уже существует"
        )

    now = datetime.now(timezone.utc)
    user_id = __import__("secrets").token_hex(12)
    await users_collection.insert_one(
        {
            "_id": user_id,
            "username": username,
            "username_lower": username_lower,
            "password_hash": await asyncio.to_thread(hash_password, password),
            "role": role,
            "created_at": now,
            "updated_at": now,
            "is_active": bool(payload.is_active),
        }
    )
    created_user = {
        "id": user_id,
        "username": username,
        "role": role,
        "created_at": now,
        "updated_at": now,
        "is_active": bool(payload.is_active),
    }
    await write_audit_log(
        request,
        "user.create",
        {
            "user_id": user_id,
            "username": username,
            "role": role,
            "is_active": bool(payload.is_active),
        },
        current_user=current_user,
    )

    return {**created_user, "created_by": current_user["id"]}


@router.post("/auth/login")
async def login(request: Request, payload: AuthCredentials, response: Response):
    username = (payload.username or "").strip()
    password = payload.password or ""
    username_lower = username.lower()
    ip = client_ip(request)

    check_login_rate_limit(ip)
    user = await users_collection.find_one({"username_lower": username_lower})
    if not user or not await asyncio.to_thread(
        verify_password, password, user.get("password_hash", "")
    ):
        note_failed_login(ip)
        raise api_error(401, "INVALID_CREDENTIALS", "Invalid username or password")
    if not user.get("is_active", True):
        raise api_error(403, "ACCESS_DENIED")
    reset_login_attempts(ip)

    role = user.get("role", USER_ROLE_EDITOR)
    if role not in {USER_ROLE_EDITOR, USER_ROLE_ADMIN}:
        role = USER_ROLE_EDITOR
        await users_collection.update_one(
            {"_id": user["_id"]},
            {"$set": {"role": role, "updated_at": datetime.now(timezone.utc)}},
        )

    session_id, expires_at = await create_session(user["_id"])
    set_session_cookie(response, session_id, expires_at)
    auth_user = serialize_user({**user, "role": role})
    await write_audit_log(
        request,
        "auth.login",
        {
            "user_id": auth_user["id"],
            "username": auth_user["username"],
            "role": auth_user["role"],
        },
        current_user=auth_user,
    )
    return auth_user


@router.post("/auth/logout")
async def logout(
    response: Response,
    current_user=Depends(get_current_user),
    session_id: Optional[str] = Cookie(default=None, alias="session_id"),
):
    if session_id:
        await sessions_collection.delete_one({"session_id": session_id})
    clear_session_cookie(response)
    return {"message": "Logged out"}


@router.get("/auth/me")
async def me(auth_context=Depends(get_auth_context)):
    return auth_context


@router.get("/users")
async def list_users(current_user=Depends(require_admin_user)):
    users = []
    async for user in users_collection.find({}, {"password_hash": 0}).sort(
        "created_at", -1
    ):
        users.append(serialize_user(user))
    return {"users": users}


@router.post("/users")
async def create_user(
    request: Request,
    payload: CreateUserPayload,
    current_user=Depends(require_admin_user),
):
    return await register(request=request, payload=payload, current_user=current_user)


@router.patch("/users/{user_id}")
async def update_user(
    request: Request,
    user_id: str,
    payload: UserUpdatePayload,
    current_user=Depends(require_admin_user),
):
    user = await users_collection.find_one({"_id": user_id})
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")

    update_data = {}
    if payload.username is not None:
        username = payload.username.strip()
        if len(username) < 3:
            raise HTTPException(
                status_code=400,
                detail="Имя пользователя должно содержать минимум 3 символа",
            )
        username_lower = username.lower()
        existing = await users_collection.find_one(
            {"username_lower": username_lower, "_id": {"$ne": user_id}}
        )
        if existing:
            raise HTTPException(
                status_code=400, detail="Пользователь с таким именем уже существует"
            )
        update_data["username"] = username
        update_data["username_lower"] = username_lower

    if payload.role is not None:
        role = payload.role.strip().lower()
        if role not in {USER_ROLE_EDITOR, USER_ROLE_ADMIN}:
            raise HTTPException(
                status_code=400, detail="Недопустимая роль пользователя"
            )
        if user.get("role") == USER_ROLE_ADMIN and role != USER_ROLE_ADMIN:
            other_admin_exists = await users_collection.count_documents(
                {"role": USER_ROLE_ADMIN, "is_active": True, "_id": {"$ne": user_id}},
                limit=1,
            )
            if not other_admin_exists:
                raise HTTPException(
                    status_code=400,
                    detail="Нельзя убрать роль последнего активного администратора",
                )
        update_data["role"] = role

    if payload.is_active is not None:
        if user.get("role") == USER_ROLE_ADMIN and not payload.is_active:
            other_admin_exists = await users_collection.count_documents(
                {"role": USER_ROLE_ADMIN, "is_active": True, "_id": {"$ne": user_id}},
                limit=1,
            )
            if not other_admin_exists:
                raise HTTPException(
                    status_code=400,
                    detail="Нельзя деактивировать последнего активного администратора",
                )
        update_data["is_active"] = bool(payload.is_active)

    if not update_data:
        raise HTTPException(status_code=400, detail="Нет полей для обновления")

    update_data["updated_at"] = datetime.now(timezone.utc)
    await users_collection.update_one({"_id": user_id}, {"$set": update_data})
    updated_user = await users_collection.find_one(
        {"_id": user_id}, {"password_hash": 0}
    )
    if not updated_user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")

    await write_audit_log(
        request,
        "user.update",
        {"user_id": user_id, "updated_fields": sorted(update_data.keys())},
        current_user=current_user,
    )
    if "role" in update_data:
        await write_audit_log(
            request,
            "user.role.change",
            {"user_id": user_id, "new_role": update_data["role"]},
            current_user=current_user,
        )
    if "is_active" in update_data:
        await write_audit_log(
            request,
            "user.activate" if update_data["is_active"] else "user.deactivate",
            {"user_id": user_id, "is_active": update_data["is_active"]},
            current_user=current_user,
        )
    return serialize_user(updated_user)


@router.patch("/users/{user_id}/password")
async def reset_user_password(
    request: Request,
    user_id: str,
    payload: UserPasswordUpdatePayload,
    current_user=Depends(require_admin_user),
):
    user = await users_collection.find_one({"_id": user_id}, {"_id": 1, "username": 1})
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")

    new_password = payload.new_password or ""
    if len(new_password) < 6:
        raise HTTPException(
            status_code=400, detail="Пароль должен содержать минимум 6 символов"
        )

    await users_collection.update_one(
        {"_id": user_id},
        {
            "$set": {
                "password_hash": await asyncio.to_thread(hash_password, new_password),
                "updated_at": datetime.now(timezone.utc),
            }
        },
    )

    await sessions_collection.delete_many({"user_id": user_id})
    await write_audit_log(
        request,
        "user.password.reset",
        {"user_id": user_id, "username": user.get("username")},
        current_user=current_user,
    )
    return {"message": "Пароль обновлён"}


@router.get("/activity-logs")
async def get_activity_logs(
    limit: int = 100,
    current_user=Depends(require_admin_user),
):
    safe_limit = max(1, min(limit, 500))
    logs = []
    async for entry in (
        activity_logs_collection.find().sort("created_at", -1).limit(safe_limit)
    ):
        logs.append(serialize_activity_log(entry))
    return {"logs": logs, "count": len(logs)}
