# Hardware BOM & Physical Budget (Draft)

> Status: **Draft — finalize MCU and power board after Phase 1 protocol verification.**

## Reference Dimensions — Plaud Note

- **Length:** ~85.6 mm
- **Width:** ~54.1 mm
- **Thickness:** ~2.99 mm
- **Internal Battery:** 400 mAh
- **Charging Interface:** Proprietary 4-pin magnetic pads on **back face, bottom center** (DC 5V / 0.5A)

## Target Dock Envelope

- **Footprint:** ~85.6 × 54.1 mm (or +3–4 mm with a recessed alignment lip — TBD)
- **Target Thickness:** ~15–20 mm total stack-up

## Candidate Components

| Subsystem | Candidate Part | Notes |
| --- | --- | --- |
| MCU | Seeed XIAO ESP32S3 (2.4 GHz) or ESP32-C5 (2.4/5 GHz) | Pending Phase 1 Wi-Fi band check |
| Storage | Compact SPI microSD module | Local recording buffer & sync ledger |
| Battery | Flat LiPo pouch (1000–1500 mAh, ~5–6 mm thick) | ~2–3 full Plaud Note recharges |
| Power / USB-C | USB-C LiPo charger + 3.3V LDO (MCU) + switchable 5V boost (Plaud) | Avoids boost idle drain during deep sleep |
| Dock Detection | Hall-effect sensor (e.g., DRV5032) | Wakes ESP32 when Plaud snaps on |
| Magnetic Head | Spare OEM Plaud 4-pin magnetic cable (shortened) | Flush-mounted in top face |
