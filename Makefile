PREFIX ?= /usr/local
CARGO ?= cargo
NIX_SHELL ?= nix develop -c
BIN = target/release/archetypon
WASM = target/wasm32-wasip1/release/archetypon_web.wasm
WASM_FEATURES = --enable-bulk-memory --enable-nontrapping-float-to-int \
	--enable-sign-ext --enable-mutable-globals --enable-simd
# Every evergreen browser runs 128-bit SIMD (Chrome 91, Firefox 89,
# Safari 16.4). Rust and the C encoders (libwebp, libdeflate) both use it.
WASM_RUSTFLAGS = -C target-feature=+simd128
WASM_CFLAGS = -msimd128
# Runs in the nix shell, which sets CFLAGS_wasm32_wasip1.
WASM_BUILD = CFLAGS_wasm32_wasip1="$$CFLAGS_wasm32_wasip1 $(WASM_CFLAGS)" \
	CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS="$(WASM_RUSTFLAGS)" \
	$(CARGO) build --release --target wasm32-wasip1 -p archetypon-web

.PHONY: all install test web web-wasm web-js clean

all:
	$(CARGO) build --release -p archetypon-cli

install:
	test -x $(BIN) || { echo 'run make first' >&2; exit 1; }
	install -d "$(DESTDIR)$(PREFIX)/bin"
	install -m 755 $(BIN) "$(DESTDIR)$(PREFIX)/bin/archetypon"
	ln -sf archetypon "$(DESTDIR)$(PREFIX)/bin/typ"

test: all
	./tests/test.sh

web: web-wasm web-js

web-wasm:
	$(NIX_SHELL) sh -c '$(WASM_BUILD)'
	$(NIX_SHELL) wasm-opt -O3 $(WASM_FEATURES) $(WASM) \
		-o web/archetypon.wasm

# web/src/*.ts -> web/app.js, worker.js, wasi.js, protocol.js/.d.ts, pool.js/.d.ts
web-js: node_modules
	npm run build

node_modules: package.json
	npm install --no-audit --no-fund
	touch node_modules

clean:
	$(CARGO) clean
	rm -f web/archetypon.wasm
