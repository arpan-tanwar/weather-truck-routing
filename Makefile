.PHONY: install dev backend frontend test test-backend test-frontend test-live e2e lint format build serve docker

install:            ## Install backend (uv) and frontend (npm) dependencies
	cd backend && uv sync
	cd frontend && npm ci && npx playwright install chromium

dev:                ## Run Django (:8000) and Vite (:5173) together
	@trap 'kill 0' INT TERM EXIT; \
	(cd backend && DJANGO_DEBUG=1 uv run python manage.py runserver 127.0.0.1:8000) & \
	(cd frontend && npm run dev -- --host 127.0.0.1) & \
	wait

backend:
	cd backend && DJANGO_DEBUG=1 uv run python manage.py runserver 127.0.0.1:8000

frontend:
	cd frontend && npm run dev

test: test-backend test-frontend   ## Unit tests (no network)

test-backend:
	cd backend && uv run pytest

test-frontend:
	cd frontend && npm test

test-live:          ## Backend checks against the real third-party APIs
	cd backend && uv run pytest -m live

e2e:                ## Playwright against the real local stack (starts servers)
	cd frontend && npx playwright test

lint:
	cd backend && uv run ruff check . && uv run ruff format --check .
	cd frontend && npm run lint && npm run format:check && npx tsc -b

format:
	cd backend && uv run ruff format . && uv run ruff check --fix .
	cd frontend && npm run format

build:              ## Production build of the frontend
	cd frontend && npm run build

serve: build        ## Single service: Django serves the built app on :8000
	cd backend && uv run gunicorn config.wsgi:application --bind 127.0.0.1:8000 --workers 2 --threads 4

docker:
	docker build -t weather-truck-routing .
	docker run --rm -p 8000:8000 -e DJANGO_ALLOWED_HOSTS=localhost,127.0.0.1 weather-truck-routing
