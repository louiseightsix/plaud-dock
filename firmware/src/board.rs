//! Board-specific pinout and hardware parameters for supported ESP32 targets.
//!
//! Selected automatically at compile time from the Cargo target triple via `build.rs`:
//! - `xtensa-esp32-espidf`   -> `cfg(board_esp32)`   (Classic ESP32 DevKit)
//! - `riscv32imc-esp-espidf` -> `cfg(board_esp32c3)` (ESP32-C3 SuperMini)

use esp_idf_svc::fs::fatfs::Fatfs;
use esp_idf_svc::hal::delay::FreeRtos;
use esp_idf_svc::hal::gpio::{AnyIOPin, Input, Output, PinDriver, Pull};
use esp_idf_svc::hal::modem::Modem;
use esp_idf_svc::hal::peripherals::Peripherals;
use esp_idf_svc::hal::sd::{spi::SdSpiHostDriver, SdCardConfiguration, SdCardDriver};
use esp_idf_svc::hal::spi::{config::DriverConfig, Dma, SpiDriver};
use esp_idf_svc::io::vfs::MountedFatfs;

#[cfg(board_esp32)]
pub const BOARD_NAME: &str = "ESP32 DevKit";

#[cfg(board_esp32c3)]
pub const BOARD_NAME: &str = "ESP32-C3 SuperMini";

#[cfg(board_esp32)]
pub const BOOT_BUTTON_LABEL: &str = "BOOT button (GPIO0)";

#[cfg(board_esp32c3)]
pub const BOOT_BUTTON_LABEL: &str = "BOOT button (GPIO9)";

#[cfg(board_esp32)]
pub const SD_PINOUT_DESC: &str = "SPI3: CS=GPIO5, SCK=GPIO18, MOSI=GPIO23, MISO=GPIO19";

#[cfg(board_esp32c3)]
pub const SD_PINOUT_DESC: &str = "SPI2: CS=GPIO10, SCK=GPIO6, MOSI=GPIO7, MISO=GPIO2";

/// SPI clock for microSD over jumper wires / compact PCB (10 MHz is reliable and >1 MB/s).
pub const SD_SPI_SPEED_KHZ: u32 = 10_000;

/// Default max Wi-Fi TX power in 0.25 dBm steps (overridable via `WIFI_TX_POWER_QDBM`).
/// - ESP32 DevKit: 78 (19.5 dBm, standard PCB antenna)
/// - ESP32-C3 SuperMini: 34 (8.5 dBm, ceramic chip antenna sweet spot)
#[cfg(board_esp32)]
pub const DEFAULT_WIFI_TX_POWER_QDBM: i8 = 78;

#[cfg(board_esp32c3)]
pub const DEFAULT_WIFI_TX_POWER_QDBM: i8 = 34;

/// Startup delay so the host serial monitor catches early boot logs cleanly.
/// Native USB Serial/JTAG on ESP32-C3 takes longer to re-enumerate than a UART bridge.
#[cfg(board_esp32)]
pub const STARTUP_CONSOLE_DELAY_MS: u32 = 500;

#[cfg(board_esp32c3)]
pub const STARTUP_CONSOLE_DELAY_MS: u32 = 1500;

#[cfg(board_esp32)]
const LED_ACTIVE_LOW: bool = false; // Standard ESP32 DevKit blue LED on GPIO2 is active-high

#[cfg(board_esp32c3)]
const LED_ACTIVE_LOW: bool = true; // ESP32-C3 SuperMini blue LED on GPIO8 is active-low

pub type MountedSdFatfs =
    MountedFatfs<Fatfs<SdCardDriver<SdSpiHostDriver<'static, SpiDriver<'static>>>>>;

#[derive(Debug, Clone)]
pub struct SdCardInfo {
    pub name: String,
    pub capacity_mb: u64,
    pub sector_size: u32,
    pub speed_khz: u32,
}

pub struct StatusLed {
    pin: PinDriver<'static, Output>,
    active_low: bool,
}

impl StatusLed {
    pub fn set_on(&mut self) {
        if self.active_low {
            let _ = self.pin.set_low();
        } else {
            let _ = self.pin.set_high();
        }
    }

    pub fn set_off(&mut self) {
        if self.active_low {
            let _ = self.pin.set_high();
        } else {
            let _ = self.pin.set_low();
        }
    }

    pub fn blink(&mut self, times: usize, on_ms: u32, off_ms: u32) {
        for _ in 0..times {
            self.set_on();
            FreeRtos::delay_ms(on_ms);
            self.set_off();
            FreeRtos::delay_ms(off_ms);
        }
    }
}

pub struct BoardUi {
    pub led: StatusLed,
    pub boot_btn: PinDriver<'static, Input>,
}

/// Board-specific SPI peripheral + GPIO pins reserved for the microSD breakout.
pub struct BoardSdHardware {
    #[cfg(board_esp32)]
    spi: esp_idf_svc::hal::spi::SPI3<'static>,
    #[cfg(board_esp32)]
    sclk: esp_idf_svc::hal::gpio::Gpio18<'static>,
    #[cfg(board_esp32)]
    mosi: esp_idf_svc::hal::gpio::Gpio23<'static>,
    #[cfg(board_esp32)]
    miso: esp_idf_svc::hal::gpio::Gpio19<'static>,
    #[cfg(board_esp32)]
    cs: esp_idf_svc::hal::gpio::Gpio5<'static>,

    #[cfg(board_esp32c3)]
    spi: esp_idf_svc::hal::spi::SPI2<'static>,
    #[cfg(board_esp32c3)]
    sclk: esp_idf_svc::hal::gpio::Gpio6<'static>,
    #[cfg(board_esp32c3)]
    mosi: esp_idf_svc::hal::gpio::Gpio7<'static>,
    #[cfg(board_esp32c3)]
    miso: esp_idf_svc::hal::gpio::Gpio2<'static>,
    #[cfg(board_esp32c3)]
    cs: esp_idf_svc::hal::gpio::Gpio10<'static>,
}

impl BoardSdHardware {
    /// Initialize the SPI microSD card and mount its FAT filesystem at `mount_point`.
    pub fn mount_fatfs(self, mount_point: &str) -> anyhow::Result<(MountedSdFatfs, SdCardInfo)> {
        let spi_driver = SpiDriver::new(
            self.spi,
            self.sclk,
            self.mosi,
            Some(self.miso),
            &DriverConfig::default().dma(Dma::Auto(4096)),
        )?;

        let mut sd_cfg = SdCardConfiguration::new();
        sd_cfg.speed_khz = SD_SPI_SPEED_KHZ;

        let sd_card_driver = SdCardDriver::new_spi(
            SdSpiHostDriver::new(
                spi_driver,
                Some(self.cs),
                AnyIOPin::none(),
                AnyIOPin::none(),
                AnyIOPin::none(),
                None,
            )?,
            &sd_cfg,
        )?;

        let card = sd_card_driver.card();
        let raw_name = unsafe { card.__bindgen_anon_1.cid.name };
        let name_bytes: Vec<u8> = raw_name
            .iter()
            .map(|&c| c as u8)
            .take_while(|&b| b != 0)
            .collect();
        let name = String::from_utf8_lossy(&name_bytes).trim().to_string();
        let sector_size = card.csd.sector_size.max(0) as u32;
        let capacity_mb = (card.csd.capacity.max(0) as u64)
            .saturating_mul(u64::from(sector_size))
            / (1024 * 1024);

        let info = SdCardInfo {
            name: if name.is_empty() {
                "SDCARD".to_string()
            } else {
                name
            },
            capacity_mb,
            sector_size,
            speed_khz: SD_SPI_SPEED_KHZ,
        };

        let mounted = MountedFatfs::mount(Fatfs::new_sdcard(0, sd_card_driver)?, mount_point, 4)?;
        Ok((mounted, info))
    }
}

pub struct BoardParts {
    pub ui: BoardUi,
    pub sd_hw: BoardSdHardware,
    pub modem: Modem<'static>,
}

/// Partition `Peripherals` into board-specific UI, SPI microSD hardware, and radio modem.
///
/// Pin assignments:
/// - ESP32 DevKit:
///   - LED = GPIO2 (active-high), BOOT = GPIO0 (active-low, internal pull-up)
///   - microSD (SPI3): CS = GPIO5, SCK = GPIO18, MOSI = GPIO23, MISO = GPIO19
///   - Note: GPIO6..=GPIO11 are connected to internal SPI flash on classic ESP32.
/// - ESP32-C3 SuperMini:
///   - LED = GPIO8 (active-low), BOOT = GPIO9 (active-low, internal pull-up)
///   - microSD (SPI2): CS = GPIO10, SCK = GPIO6, MOSI = GPIO7, MISO = GPIO2
pub fn init_board(peripherals: Peripherals) -> anyhow::Result<BoardParts> {
    let pins = peripherals.pins;

    #[cfg(board_esp32)]
    let (led_pin, boot_pin, sd_hw) = (
        PinDriver::output(pins.gpio2)?,
        PinDriver::input(pins.gpio0, Pull::Up)?,
        BoardSdHardware {
            spi: peripherals.spi3,
            sclk: pins.gpio18,
            mosi: pins.gpio23,
            miso: pins.gpio19,
            cs: pins.gpio5,
        },
    );

    #[cfg(board_esp32c3)]
    let (led_pin, boot_pin, sd_hw) = (
        PinDriver::output(pins.gpio8)?,
        PinDriver::input(pins.gpio9, Pull::Up)?,
        BoardSdHardware {
            spi: peripherals.spi2,
            sclk: pins.gpio6,
            mosi: pins.gpio7,
            miso: pins.gpio2,
            cs: pins.gpio10,
        },
    );

    let mut led = StatusLed {
        pin: led_pin,
        active_low: LED_ACTIVE_LOW,
    };
    led.set_off();

    Ok(BoardParts {
        ui: BoardUi {
            led,
            boot_btn: boot_pin,
        },
        sd_hw,
        modem: peripherals.modem,
    })
}
