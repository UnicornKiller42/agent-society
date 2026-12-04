# Small Society

A tiny society that runs on four simple rules. A few hundred little people live on a dark map where food grows. They eat, look for food, have children, and when two of them meet they share or steal. Nobody controls anything. You just watch groups form, mix, split and fade.

**Try it:** https://unicornkiller42.github.io/agent-society/

## What to try

- Just watch. Each color is a family. Spiky red marks are stealers; plain soft dots are sharers.
- Watch the numbers on the right: how many people there are, how many groups, and whether sharers or stealers are winning.
- Pause, change the speed (1× to 8×) or start a new world. Space pauses, N starts a new world.
- Every world has a seed in the address (`#seed=2026`), so you can share a world.

## The rules

1. **Eat** food when hungry. Food grows back slowly.
2. **Walk toward food** nearby. They also like to stay close to family.
3. **Have a child** when well fed. The child takes after its parent: a similar color and a similar nature, with small changes.
4. **When two meet:** family tends to share food with a hungrier relative; strangers may steal. Each person has its own nature, somewhere between sharer and stealer.

A "group" is a cluster of people who are close together and see each other as family.

## How it is built

The world runs in Rust, compiled to WebAssembly (`society.wasm`). The page (`index.html`, `style.css`, `js/main.js`) only draws it and handles the buttons. There is no build step to open the page: serve the folder with any static server and open `index.html`:

```
python3 -m http.server
```

To rebuild the WebAssembly module (Rust 1.85 or newer, with the `wasm32-unknown-unknown` target):

```
cd rust
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/society.wasm ../society.wasm
```

Run the Rust checks with `cd rust && cargo test --release`.

## License

MIT
