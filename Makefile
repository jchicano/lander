.PHONY: check typecheck test build

check: typecheck test build

typecheck:
	npm run typecheck

test:
	npm test

build:
	npm run build
