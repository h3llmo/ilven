"""Homework cleaner engine: HTTP wrapper around engine.py.

Only the homework-cleaner service reaches it (private network without internet access, shared token). It keeps
nothing: every request carries its image and gets its result back.
"""
from __future__ import annotations

import hmac
import json
import os
from pathlib import Path

import cv2
from fastapi import FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field, ValidationError

import engine

MAX_BYTES = 30 * 1024 * 1024
TOKEN = Path(os.environ["ENGINE_TOKEN_FILE"]).read_text().strip() if os.environ.get("ENGINE_TOKEN_FILE") else os.environ.get("ENGINE_TOKEN", "")
MODEL = Path(os.environ.get("ENGINE_MODEL", "/app/model/fcn.onnx"))

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
_detector: engine.Detector | None = None


def detector() -> engine.Detector:
    global _detector
    if _detector is None:
        _detector = engine.Detector(MODEL, threads=int(os.environ.get("ENGINE_THREADS", "2")))
    return _detector


class ZoneIn(BaseModel):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)
    mode: str = Field(default="clear", pattern="^(clear|color)$")


def check(token: str | None) -> None:
    if not TOKEN or not token or not hmac.compare_digest(token, TOKEN):
        raise HTTPException(401, "token required")


async def image(req: Request):
    data = await req.body()
    if not data or len(data) > MAX_BYTES:
        raise HTTPException(413, "image missing or too large")
    try:
        return engine.decode(data)
    except ValueError as e:
        raise HTTPException(400, str(e)) from None


def png(img) -> Response:
    ok, buf = cv2.imencode(".png", img, [cv2.IMWRITE_PNG_COMPRESSION, 6])
    return Response(buf.tobytes(), media_type="image/png")


@app.get("/healthz")
def healthz():
    return {"ok": True, "model": MODEL.exists()}


@app.post("/corners")
async def corners(req: Request, x_engine_token: str | None = Header(None)):
    check(x_engine_token)
    img = await image(req)
    c, found = engine.guess_corners(img)
    return {"corners": c, "found": found, "width": img.shape[1], "height": img.shape[0]}


@app.post("/scan")
async def scan(req: Request, corners: str | None = Query(None, max_length=400), x_engine_token: str | None = Header(None)):
    check(x_engine_token)
    img = await image(req)
    q = None
    if corners:
        try:
            q = json.loads(corners)
            assert isinstance(q, list) and len(q) == 4 and all(len(p) == 2 and all(-0.1 <= float(v) <= 1.1 for v in p) for p in q)
        except Exception:
            raise HTTPException(400, "corners: four [x, y] pairs in fractions of the photo") from None
    return png(engine.scan(img, q))


@app.post("/propose")
async def propose(req: Request, x_engine_token: str | None = Header(None)):
    check(x_engine_token)
    img = await image(req)
    zones = detector().propose(img)
    return {"zones": [z.__dict__ for z in zones]}


@app.post("/clean")
async def clean(req: Request, zones: str = Query(..., max_length=60_000), x_engine_token: str | None = Header(None)):
    check(x_engine_token)
    try:
        zs = [ZoneIn(**z) for z in json.loads(zones)][:200]
    except (ValueError, TypeError, ValidationError):
        raise HTTPException(400, "zones: a list of {x, y, w, h, mode} in page fractions") from None
    img = await image(req)
    return png(engine.clean(img, [engine.Zone(**z.model_dump()) for z in zs]))


@app.post("/pdf")
async def pdf(req: Request, x_engine_token: str | None = Header(None)):
    check(x_engine_token)
    return Response(engine.to_pdf(await image(req)), media_type="application/pdf")


MAX_PAGES = 40


@app.post("/pdf-pages")
async def pdf_pages(req: Request, x_engine_token: str | None = Header(None)):
    """Several pages in one PDF. Body: for each page, its length (4 bytes, big-endian) then its bytes."""
    check(x_engine_token)
    data = await req.body()
    if len(data) > MAX_BYTES * 4:
        raise HTTPException(413, "too large")
    imgs, i = [], 0
    try:
        while i < len(data):
            n = int.from_bytes(data[i:i + 4], "big")
            if n <= 0 or i + 4 + n > len(data) or len(imgs) >= MAX_PAGES:
                raise ValueError("pages: length-prefixed images, at most %d" % MAX_PAGES)
            imgs.append(engine.decode(data[i + 4:i + 4 + n]))
            i += 4 + n
    except ValueError as e:
        raise HTTPException(400, str(e)) from None
    if not imgs:
        raise HTTPException(400, "no pages")
    return Response(engine.to_pdf(imgs), media_type="application/pdf")


@app.exception_handler(HTTPException)
async def http_error(_req: Request, e: HTTPException):
    return JSONResponse({"error": "engine_error", "message": e.detail}, status_code=e.status_code)
