SHELL := /bin/bash

.PHONY: check ui-check zip install pack

# Run all project checks
check:
	./scripts/check-all.sh

# Static checks on the panel, popup and settings
ui-check:
	bash ./scripts/check-ui.sh

# Build the extension zip into dist/
zip:
	./scripts/build-locale.sh
	./scripts/pack.sh

# Install the zip already in dist/
install:
	./scripts/install.sh

# Build and install
pack: zip install
