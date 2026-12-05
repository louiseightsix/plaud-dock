# plaud-probe

Host-side Phase 1 tool for discovering the Plaud Note over BLE, testing the encrypted handshake, inspecting Wi-Fi Fast Transfer (including 2.4 GHz vs 5 GHz band verification), and pulling test `.ogg` recordings from a laptop.

With Rust chosen for `firmware/`, protocol framing and crypto discovered here can live in a shared, platform-agnostic Rust crate and be tested on desktop (e.g., via `btleplug`) before deploying to the ESP32.
