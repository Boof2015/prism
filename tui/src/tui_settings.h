#pragma once

#include "dashboard_layout.h"
#include "meter_display_model.h"
#include "scope_plot_model.h"

#include <filesystem>
#include <string>
#include <vector>

namespace Prism::Tui {

enum class SettingsPage {
    Home,
    Appearance,
    General,
    Spectrum,
    Oscilloscope,
    Vectorscope,
    VUMeter,
    LUFSMeter,
    Spectrogram,
    Waveform,
    Waterfall,
};

enum class SettingId {
    Theme,
    TerminalCompatibility,
    InputTrim,
    UndoEqualizer,
    RefreshRate,
    SpectrumPeakReadout,
    SpectrumTilt,
    OscilloscopePitchLock,
    OscilloscopeFrequencyReadout,
    OscilloscopeTraceWeight,
    VectorscopeMode,
    VectorscopeGuides,
    VectorscopeDetail,
    VUMeterMode,
    VUMeterOrientation,
    VUNeedleChannels,
    VUReferenceLevel,
    LUFSReadout,
    SpectrogramColor,
    SpectrogramClarity,
    SpectrogramScale,
    SpectrogramOrientation,
    SpectrogramScrollSpeed,
    SpectrogramContrast,
    SpectrogramTilt,
    WaveformMode,
    WaveformScrollSpeed,
    WaveformMultiband,
    WaterfallHistory,
    WaterfallDensity,
    WaterfallHeat,
    WaterfallGuides,
    WaterfallFft,
    WaterfallScale,
    WaterfallRange,
    WaterfallSmoothing,
    WaterfallTilt,

};

enum class VectorscopeDetail {
    Balanced,
    Detailed,
    Maximum,
};

enum class SpectrogramColorMode { Heat, Mono };
enum class SpectrogramClarity { Classic, Sharp, Sharper };
enum class SpectrogramScale { Mel, Logarithmic, Linear };
enum class SpectrogramOrientation { Horizontal, Vertical };
enum class WaveformMode { Mono, Stereo };
enum class TerminalCompatibilityMode { Modern, Compatible, Safe };

struct TuiSettings {
    int waterfallHistorySeconds = 5;
    int waterfallDensity = 1;
    bool waterfallHeat = false;
    bool waterfallGuides = true;
    int waterfallFftSize = 2048;
    SpectrogramScale waterfallScale = SpectrogramScale::Logarithmic;
    bool waterfallAudibleRange = false;
    float waterfallSmoothing = 0.9f;
    float waterfallTiltDbPerOctave = 2.0f;

    std::string themeId = "Default";
    TerminalCompatibilityMode terminalCompatibility =
        TerminalCompatibilityMode::Modern;
    float inputTrimDb = 0.0f;
    bool undoEqualizer = true;
    int refreshRate = 60;
    RackLayout rackLayout = defaultRackLayout();
    bool spectrumPeakReadout = true;
    float spectrumTiltDbPerOctave = 2.0f;
    bool oscilloscopePitchLock = true;
    bool oscilloscopeFrequencyReadout = true;
    int oscilloscopeTraceWeight = 2;
    VectorscopeMode vectorscopeMode = VectorscopeMode::Lissajous;
    bool vectorscopeGuides = true;
    VectorscopeDetail vectorscopeDetail = VectorscopeDetail::Detailed;
    VUMeterMode vuMeterMode = VUMeterMode::Bar;
    VUMeterOrientation vuMeterOrientation = VUMeterOrientation::Horizontal;
    VUNeedleChannels vuNeedleChannels = VUNeedleChannels::Stereo;
    float vuReferenceDbfs = -14.0f;
    LUFSReadout lufsReadout = LUFSReadout::ShortTerm;
    SpectrogramColorMode spectrogramColor = SpectrogramColorMode::Heat;
    SpectrogramClarity spectrogramClarity = SpectrogramClarity::Sharper;
    SpectrogramScale spectrogramScale = SpectrogramScale::Logarithmic;
    SpectrogramOrientation spectrogramOrientation = SpectrogramOrientation::Horizontal;
    float spectrogramScrollSpeed = 2.0f;
    float spectrogramContrast = 1.0f;
    float spectrogramTiltDbPerOctave = 4.0f;
    WaveformMode waveformMode = WaveformMode::Mono;
    int waveformScrollSpeed = 1;
    bool waveformMultiband = false;
};

struct SettingDescriptor {
    SettingId id;
    const char* name;
    const char* description;
};

TuiSettings normalizeSettings(TuiSettings settings);
bool operator==(const TuiSettings& left, const TuiSettings& right);
bool operator!=(const TuiSettings& left, const TuiSettings& right);

std::vector<SettingsPage> settingsPages();
const char* settingsPageName(SettingsPage page);
const char* settingsPageDescription(SettingsPage page);
const std::vector<SettingDescriptor>& settingsForPage(SettingsPage page);

std::string settingValue(const TuiSettings& settings, SettingId setting);
bool settingIsBoolean(SettingId setting);
bool adjustSetting(TuiSettings& settings, SettingId setting, int direction);
bool resetSetting(TuiSettings& settings, SettingId setting);

const char* spectrogramColorName(SpectrogramColorMode mode);
const char* spectrogramClarityName(SpectrogramClarity clarity);
const char* spectrogramScaleName(SpectrogramScale scale);
const char* spectrogramOrientationName(SpectrogramOrientation orientation);
const char* waveformModeName(WaveformMode mode);
const char* terminalCompatibilityName(TerminalCompatibilityMode mode);
int effectiveRefreshRate(int requestedRate, TerminalCompatibilityMode mode);

std::filesystem::path defaultSettingsPath();
TuiSettings parseSettingsText(const std::string& text,
                              const TuiSettings& fallback = TuiSettings{});
std::string serializeSettingsText(const TuiSettings& settings,
                                  bool includeRefreshRate = true);
TuiSettings loadSettings(const std::filesystem::path& path);
bool saveSettings(const TuiSettings& settings,
                  const std::filesystem::path& path,
                  std::string* error = nullptr);

}  // namespace Prism::Tui
