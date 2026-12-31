#include "equalizer_apo.h"

#if defined(_WIN32)
#include <windows.h>
#endif

#define DRWAV_API static
#define DRWAV_PRIVATE static
#define DR_WAV_NO_STDIO
#define DR_WAV_IMPLEMENTATION
#include "../vendor/dr_libs/dr_wav.h"
#include "../vendor/r8brain/CDSPRealFFT.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstring>
#include <fstream>
#include <iterator>
#include <locale>
#include <map>
#include <regex>
#include <sstream>
#include <utility>

namespace Prism::Capture {
namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr double kNepersPerDb = 0.11512925464970229;   // ln(10) / 20
constexpr double kMaxRestoreDb = 60.0;                 // how far below its loudest band a cut is still undone
constexpr double kMaxAlignSeconds = 2.0;
constexpr size_t kMinimumHistory = 64;                 // blocks kept so that a longer filter can take over
constexpr int kIncludeDepthLimit = 100;                // same limit as Equalizer APO
constexpr int kIncludedFileLimit = 1000;

// ---- Filters as Equalizer APO builds them -------------------------------------------------------

// b0 + b1 z^-1 + ... over 1 + a1 z^-1 + ..., both of the same length.
struct Section {
    std::vector<double> b, a;

    void run(std::vector<double>& signal) const {
        const size_t order = b.size() - 1;
        std::vector<double> state(order + 1, 0.0);
        for (double& sample : signal) {
            const double input = sample, output = b[0] * input + state[0];
            for (size_t i = 0; i < order; ++i) {
                state[i] = state[i + 1] + b[i + 1] * input - a[i + 1] * output;
                // A decayed response would otherwise crawl through denormal numbers.
                if (std::abs(state[i]) < 1e-60) state[i] = 0;
            }
            sample = output;
        }
    }
};

struct Impulse {
    std::shared_ptr<const std::vector<double>> taps;
};

enum class Biquad { Peak, LowPass, HighPass, BandPass, LowShelf, HighShelf, Notch, AllPass };

struct BiquadSettings {
    Biquad type = Biquad::Peak;
    double frequency = 0, gainDb = 0;
    double width = 0;                  // Q, or octaves / shelf slope when widthIsBandwidth is set
    bool widthIsBandwidth = false;
    bool cornerFrequency = false;      // LS and HS name the corner, LSC and HSC the centre
};

// The Audio EQ Cookbook filters, with Equalizer APO's shelf conventions.
Section designBiquad(BiquadSettings s, double sampleRate) {
    const bool shelf = s.type == Biquad::LowShelf || s.type == Biquad::HighShelf;
    if (shelf && s.cornerFrequency) {
        double slope = s.width;
        if (!s.widthIsBandwidth) {
            const double amplitude = std::pow(10, s.gainDb / 40);
            slope = 1 / ((1 / (s.width * s.width) - 2) / (amplitude + 1 / amplitude) + 1);
        }
        const double shift = std::pow(10, std::abs(s.gainDb) / 80 / slope);
        s.frequency = s.type == Biquad::LowShelf ? s.frequency * shift : s.frequency / shift;
    }
    const double A = std::pow(10, s.gainDb / 40);
    const double w = 2 * kPi * s.frequency / sampleRate, sn = std::sin(w), cs = std::cos(w);
    const double alpha = !s.widthIsBandwidth ? sn / (2 * s.width)
        : shelf ? sn / 2 * std::sqrt((A + 1 / A) * (1 / s.width - 1) + 2)
                : sn * std::sinh(std::log(2.0) / 2 * s.width * w / sn);
    const double beta = 2 * std::sqrt(A) * alpha;
    double b0 = 1, b1 = -2 * cs, b2 = 1, a0 = 1 + alpha, a1 = -2 * cs, a2 = 1 - alpha;
    switch (s.type) {
        case Biquad::Peak:
            b0 = 1 + alpha * A; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a2 = 1 - alpha / A;
            break;
        case Biquad::LowPass: b0 = b2 = (1 - cs) / 2; b1 = 1 - cs; break;
        case Biquad::HighPass: b0 = b2 = (1 + cs) / 2; b1 = -(1 + cs); break;
        case Biquad::BandPass: b0 = alpha; b1 = 0; b2 = -alpha; break;
        case Biquad::Notch: break;
        case Biquad::AllPass: b0 = 1 - alpha; b2 = 1 + alpha; break;
        case Biquad::LowShelf:
            b0 = A * ((A + 1) - (A - 1) * cs + beta);
            b1 = 2 * A * ((A - 1) - (A + 1) * cs);
            b2 = A * ((A + 1) - (A - 1) * cs - beta);
            a0 = (A + 1) + (A - 1) * cs + beta;
            a1 = -2 * ((A - 1) + (A + 1) * cs);
            a2 = (A + 1) + (A - 1) * cs - beta;
            break;
        case Biquad::HighShelf:
            b0 = A * ((A + 1) + (A - 1) * cs + beta);
            b1 = -2 * A * ((A - 1) + (A + 1) * cs);
            b2 = A * ((A + 1) + (A - 1) * cs - beta);
            a0 = (A + 1) - (A - 1) * cs + beta;
            a1 = 2 * ((A - 1) - (A + 1) * cs);
            a2 = (A + 1) - (A - 1) * cs - beta;
            break;
    }
    return {{b0 / a0, b1 / a0, b2 / a0}, {1, a1 / a0, a2 / a0}};
}

// Real FFT in r8brain's packed layout: [0] is DC, [1] is Nyquist, then (real, imaginary) pairs.
class RealFft {
public:
    explicit RealFft(size_t size) : fft_(bitsFor(size)), scale_(fft_->getInvMulConst()) {}
    void forward(std::vector<double>& values) const { fft_->forward(values.data()); }
    void inverse(std::vector<double>& values) const {
        fft_->inverse(values.data());
        for (double& value : values) value *= scale_;
    }

private:
    static int bitsFor(size_t size) {
        int bits = 0;
        while ((size_t{1} << bits) < size) ++bits;
        return bits;
    }
    r8b::CDSPRealFFTKeeper fft_;
    double scale_;
};

void multiplySpectra(std::vector<double>& target, const std::vector<double>& factor) {
    target[0] *= factor[0];
    target[1] *= factor[1];
    for (size_t i = 2; i < target.size(); i += 2) {
        const double re = target[i] * factor[i] - target[i + 1] * factor[i + 1];
        target[i + 1] = target[i] * factor[i + 1] + target[i + 1] * factor[i];
        target[i] = re;
    }
}

// Given a log-magnitude spectrum, produces the complex logarithm of the minimum-phase spectrum
// with that magnitude, by folding the cepstrum onto positive time.
void foldCepstrum(const RealFft& fft, std::vector<double>& spectrum) {
    fft.inverse(spectrum);
    const size_t half = spectrum.size() / 2;
    for (size_t i = 1; i < half; ++i) spectrum[i] *= 2;
    std::fill(spectrum.begin() + static_cast<std::ptrdiff_t>(half) + 1, spectrum.end(), 0.0);
    fft.forward(spectrum);
}

using GainNodes = std::vector<std::pair<double, double>>;  // (Hz, dB), sorted by frequency

double graphicGainAt(const GainNodes& nodes, double frequency) {
    if (nodes.empty()) return 0;
    const auto right = std::lower_bound(nodes.begin(), nodes.end(), frequency,
        [](const auto& node, double value) { return node.first < value; });
    if (right == nodes.begin()) return right->second;
    if (right == nodes.end()) return nodes.back().second;
    const auto left = std::prev(right);
    if (left->second == right->second) return left->second;
    const double t = std::log(frequency / left->first) / std::log(right->first / left->first);
    return left->second + t * (right->second - left->second);
}

// GraphicEQ is a 16384-tap minimum-phase filter. Equalizer APO mirrors its gains one bin off centre
// (bin 2N-1-i repeats bin i), which shows on steep slopes at low frequencies, so the design here
// follows it: the offset adds an odd part to the spectrum beside the usual even one.
std::vector<double> graphicEqImpulse(const GainNodes& nodes, double sampleRate) {
    constexpr size_t size = 32768, half = size / 2;
    std::vector<double> gain(half), even(size, 0.0), odd(size, 0.0);
    for (size_t i = 0; i < half; ++i) {
        gain[i] = std::max(-100.0, graphicGainAt(nodes, i * sampleRate / size)) * kNepersPerDb;
    }
    even[0] = gain[0];
    even[1] = gain[half - 1];
    for (size_t k = 1; k < half; ++k) {
        even[2 * k] = (gain[k] + gain[k - 1]) / 2;
        odd[2 * k + 1] = (gain[k] - gain[k - 1]) / 2;
    }
    const RealFft fft(size);
    foldCepstrum(fft, even);
    foldCepstrum(fft, odd);
    even[0] = std::exp(even[0]) * std::cos(odd[0]);
    even[1] = std::exp(even[1]) * std::cos(odd[1]);
    for (size_t i = 2; i < size; i += 2) {
        const double magnitude = std::exp(even[i]), phase = even[i + 1];
        const double re = magnitude * std::cos(phase), im = magnitude * std::sin(phase);
        const double cosRe = std::cos(odd[i]) * std::cosh(odd[i + 1]);
        const double cosIm = -std::sin(odd[i]) * std::sinh(odd[i + 1]);
        even[i] = re * cosRe - im * cosIm;
        even[i + 1] = re * cosIm + im * cosRe;
    }
    fft.inverse(even);
    even.resize(half);
    for (size_t i = 0; i < half; ++i) even[i] *= 0.5 * (1 + std::cos(kPi * i / half));
    return even;
}

// ---- Reading the configuration ------------------------------------------------------------------

// What the configuration does to one channel: which input it carries and through which filters.
struct Route {
    int source = -1;                   // -1 is silence
    bool mixed = false;                // a sum of several inputs
    double gain = 1;
    double delay = 0;                  // samples
    std::vector<Section> sections;
    std::vector<Impulse> impulses;
    std::string signature;
};

bool isSpace(char c) { return std::isspace(static_cast<unsigned char>(c)) != 0; }

std::string trim(const std::string& text) {
    size_t begin = 0, end = text.size();
    while (begin < end && isSpace(text[begin])) ++begin;
    while (end > begin && isSpace(text[end - 1])) --end;
    return text.substr(begin, end - begin);
}

std::string lower(std::string text) {
    for (char& c : text) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + ('a' - 'A'));
    return text;
}

std::string upper(std::string text) {
    for (char& c : text) if (c >= 'a' && c <= 'z') c = static_cast<char>(c - ('a' - 'A'));
    return text;
}

std::string replaceAll(std::string text, const std::string& from, const std::string& to) {
    for (size_t at = 0; (at = text.find(from, at)) != std::string::npos; at += to.size()) text.replace(at, from.size(), to);
    return text;
}

std::vector<std::string> split(const std::string& text, char separator) {
    std::vector<std::string> parts;
    std::istringstream stream(text);
    for (std::string part; std::getline(stream, part, separator);) if (!part.empty()) parts.push_back(part);
    return parts;
}

constexpr const char* kNumberCharacters = "+-.0123456789Ee";

// Like strtod, but independent of the process locale. Unreadable numbers count as zero.
double toNumber(const std::string& text) {
    std::istringstream stream(text.substr(0, text.find_first_not_of(kNumberCharacters)));
    stream.imbue(std::locale::classic());
    double value = 0;
    return stream >> value ? value : 0;
}

bool isUtf8(const std::string& text) {
    for (size_t i = 0; i < text.size();) {
        const auto lead = static_cast<unsigned char>(text[i]);
        const size_t length = lead < 0x80 ? 1 : lead >= 0xC2 && lead < 0xE0 ? 2 : lead >= 0xE0 && lead < 0xF0 ? 3
            : lead >= 0xF0 && lead < 0xF5 ? 4 : 0;
        if (length == 0 || i + length > text.size()) return false;
        for (size_t k = 1; k < length; ++k) if ((static_cast<unsigned char>(text[i + k]) & 0xC0) != 0x80) return false;
        i += length;
    }
    return true;
}

#if defined(_WIN32)
std::wstring widen(const std::string& text, UINT codePage) {
    std::wstring wide(text.size(), L'\0');
    wide.resize(static_cast<size_t>(MultiByteToWideChar(
        codePage, 0, text.data(), static_cast<int>(text.size()), wide.data(), static_cast<int>(wide.size()))));
    return wide;
}
#endif

std::filesystem::path pathFromUtf8(const std::string& text) {
#if defined(_WIN32)
    return widen(text, CP_UTF8);
#else
    return text;
#endif
}

// Equalizer APO reads UTF-8 and falls back to the system code page line by line.
std::string decodeLine(const std::string& line) {
    if (isUtf8(line)) return line;
#if defined(_WIN32)
    const std::wstring wide = widen(line, CP_ACP);
    std::string text(wide.size() * 3, '\0');
    text.resize(static_cast<size_t>(WideCharToMultiByte(
        CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), text.data(), static_cast<int>(text.size()), nullptr, nullptr)));
    return text;
#else
    return line;
#endif
}

class ConfigReader {
public:
    enum class Stage { PreMix, PostMix };

    explicit ConfigReader(const EqualizerDevice& device) : device_(device) {}

    std::vector<Route> run(Stage stage, std::vector<Route> routes) {
        stage_ = stage;
        names_ = channelNames();
        routes_ = std::move(routes);
        selected_.clear();
        for (size_t i = 0; i < names_.size(); ++i) selected_.push_back(i);
        deviceMatches_ = true;
        // Without a Stage: line filters belong to the last stage that is installed.
        stageMatches_ = stage == Stage::PostMix || !device_.postMixInstalled;
        depth_ = filesRead_ = 0;
        readFile(device_.configDirectory / "config.txt");
        routes_.resize(device_.channelCount);
        return std::move(routes_);
    }

    // Problems that concern some channels only start with their names.
    std::string describe(const std::vector<uint32_t>& channels, const std::string& text) const {
        if (channels.size() == device_.channelCount) return text;
        const auto all = channelNames();
        std::string names;
        for (const uint32_t channel : channels) names += (names.empty() ? "" : ", ") + all[channel];
        return names + ": " + text;
    }

    const std::vector<std::string>& problems() const { return problems_; }
    bool understood() const { return understood_; }
    bool busy() const { return busy_; }

private:
    const EqualizerDevice& device_;
    Stage stage_ = Stage::PostMix;
    std::vector<std::string> names_;
    std::vector<Route> routes_;
    std::vector<size_t> selected_;
    bool deviceMatches_ = true, stageMatches_ = true, understood_ = true, busy_ = false;
    int depth_ = 0, filesRead_ = 0;
    std::vector<std::string> problems_;

    void problem(const std::string& text) {
        if (std::find(problems_.begin(), problems_.end(), text) == problems_.end()) problems_.push_back(text);
    }

    void giveUp(const std::string& text) {
        problem(text);
        understood_ = false;
    }

    std::vector<std::string> channelNames() const {
        static constexpr const char* speakers[] = {"L", "R", "C", "LFE", "RL", "RR", "", "", "RC", "SL", "SR"};
        uint32_t mask = device_.channelMask;
        if (mask == 0) {
            switch (device_.channelCount) {
                case 1: mask = 0x4; break;
                case 2: mask = 0x3; break;
                case 4: mask = 0x33; break;
                case 6: mask = 0x60F; break;
                case 8: mask = 0x63F; break;
                default: break;
            }
        }
        std::vector<std::string> names;
        for (uint32_t bit = 0; bit < 31 && names.size() < device_.channelCount; ++bit) {
            if ((mask & (uint32_t{1} << bit)) == 0) continue;
            const bool named = bit < std::size(speakers) && *speakers[bit] != '\0';
            names.push_back(named ? speakers[bit] : std::to_string(names.size() + 1));
        }
        while (names.size() < device_.channelCount) names.push_back(std::to_string(names.size() + 1));
        return names;
    }

    int channelIndex(const std::string& word) const {
        if (!word.empty() && word[0] >= '0' && word[0] <= '9') {
            const int index = std::atoi(word.c_str()) - 1;
            return index >= 0 && index < static_cast<int>(names_.size()) ? index : -1;
        }
        const auto find = [&](const std::string& name) {
            const auto at = std::find(names_.begin(), names_.end(), name);
            return at == names_.end() ? -1 : static_cast<int>(at - names_.begin());
        };
        const int exact = find(word);
        if (exact >= 0) return exact;
        // Side and rear speakers stand in for each other when a layout has only one pair.
        static const std::map<std::string, std::string> aliases = {
            {"SL", "RL"}, {"SR", "RR"}, {"RL", "SL"}, {"RR", "SR"}, {"SUB", "LFE"}};
        const auto alias = aliases.find(word);
        return alias == aliases.end() ? -1 : find(alias->second);
    }

    bool matchesDevice(const std::string& pattern) const {
        static const std::regex guid("\\{[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\}");
        const std::string full = lower(device_.name), plain = lower(std::regex_replace(device_.name, guid, ""));
        for (const auto& alternative : split(trim(pattern), ';')) {
            const auto words = split(lower(alternative), ' ');
            if (words.empty()) continue;
            if (words.size() == 1 && words[0] == "all") return true;
            if (std::all_of(words.begin(), words.end(), [&](const std::string& word) {
                    return (word.find('{') == std::string::npos ? plain : full).find(word) != std::string::npos;
                })) return true;
        }
        return false;
    }

    static std::filesystem::path resolve(const std::filesystem::path& file, const std::string& value) {
        const auto path = pathFromUtf8(trim(value));
        if (path.is_absolute()) return path;
        // Like Equalizer APO, only accept the system's own separator before the file name: after
        // "Include: sub/a.txt", files named in a.txt are looked up beside the outer file.
        auto directory = file.native();
        directory.resize(directory.rfind(std::filesystem::path::preferred_separator) + 1);
        return std::filesystem::path(directory) / path;
    }

    void readFile(const std::filesystem::path& path) {
        if (device_.isCancelled()) return;
        if (++filesRead_ > kIncludedFileLimit) return giveUp("Includes too many files to follow.");
        // Default sharing never keeps Equalizer APO or an editor from writing the file.
        std::ifstream stream(path, std::ios::binary);
        if (!stream) {
            // Equalizer APO skips missing files but waits for one that an editor still holds open.
            std::error_code error;
            if (std::filesystem::exists(path, error)) {
                busy_ = true;
                giveUp("A configuration file could not be read.");
            }
            return;
        }
        ++depth_;
        const auto selected = selected_;
        const bool stageMatches = stageMatches_;
        for (std::string line; std::getline(stream, line);) {
            if (!line.empty() && line.back() == '\r') line.pop_back();
            line = decodeLine(line);
            const size_t colon = line.find(':');
            if (colon != std::string::npos) command(path, trim(line.substr(0, colon)), line.substr(colon + 1));
        }
        // An included file cannot change the selections of the file that includes it.
        selected_ = selected;
        stageMatches_ = stageMatches;
        deviceMatches_ = true;
        --depth_;
    }

    void command(const std::filesystem::path& file, const std::string& key, const std::string& value) {
        if (key == "Device") deviceMatches_ = matchesDevice(value);
        if (!deviceMatches_ || key.empty() || key[0] == '#') return;
        if (key == "If" || key == "ElseIf" || key == "Else" || key == "EndIf") {
            return giveUp("Uses If conditions, which Prism does not evaluate.");
        }
        // Eval only sets variables. It matters where they are used, which the checks below catch,
        // before Include and Stage because Equalizer APO evaluates expressions first.
        if ((key == "Include" || key == "Stage") && value.find('`') != std::string::npos) {
            return giveUp("Uses inline expressions, which Prism does not evaluate.");
        }
        if (key == "Include") {
            if (depth_ <= kIncludeDepthLimit) readFile(resolve(file, value));
            return;
        }
        if (key == "Stage") {
            const auto parts = split(lower(trim(value)), ' ');
            stageMatches_ = std::find(parts.begin(), parts.end(), stage_ == Stage::PreMix ? "pre-mix" : "post-mix") != parts.end();
        }
        if (!stageMatches_) return;

        const bool processes = key == "Channel" || key == "Preamp" || key.rfind("Filter", 0) == 0 || key == "Delay"
            || key == "Copy" || key == "Convolution" || key == "GraphicEQ"
            || key == "VSTPlugin" || key == "LoudnessCorrection";
        if (processes && value.find('`') != std::string::npos) {
            return giveUp("Uses inline expressions, which Prism does not evaluate.");
        }
        if (key == "Channel") selectChannels(value);
        else if (key == "Preamp") addPreamp(value);
        else if (key.rfind("Filter", 0) == 0) addFilter(value);
        else if (key == "Delay") addDelay(value);
        else if (key == "Copy") copyChannels(value);
        else if (key == "Convolution") addConvolution(resolve(file, value));
        else if (key == "GraphicEQ") addGraphicEq(value);
        else if (key == "VSTPlugin") untouchable("VST plugin");
        else if (key == "LoudnessCorrection") {
            static const std::regex statePattern("State\\s+(0|1)");
            static const std::regex levelPattern("ReferenceLevel\\s+[-+0-9]+");
            static const std::regex offsetPattern("ReferenceOffset\\s+[-+0-9]+");
            std::smatch state;
            if (std::regex_search(value, state, statePattern) && state.str(1) == "1"
                && std::regex_search(value, levelPattern) && std::regex_search(value, offsetPattern)) {
                untouchable("Loudness correction");
            }
        }
    }

    template <typename Change>
    void change(const std::string& signature, Change&& apply) {
        for (const size_t index : selected_) {
            apply(routes_[index]);
            routes_[index].signature += signature + '\n';
        }
    }

    void untouchable(const std::string& what) {
        if (!selected_.empty()) problem(what + " cannot be undone.");
    }

    void selectChannels(const std::string& value) {
        std::vector<bool> chosen(names_.size(), false);
        for (const auto& word : split(upper(value), ' ')) {
            if (word == "ALL") chosen.assign(names_.size(), true);
            const int index = channelIndex(word);
            if (index >= 0) chosen[static_cast<size_t>(index)] = true;
        }
        selected_.clear();
        for (size_t i = 0; i < chosen.size(); ++i) if (chosen[i]) selected_.push_back(i);
    }

    void addPreamp(const std::string& value) {
        const std::string text = trim(replaceAll(value, ",", "."));
        if (text.empty() || std::string(kNumberCharacters).find(text[0]) == std::string::npos) return;
        const double db = toNumber(text);
        if (db == 0) return;
        change("preamp " + text, [&](Route& route) { route.gain *= std::pow(10, db / 20); });
    }

    void addDelay(const std::string& value) {
        std::istringstream stream(replaceAll(value, ",", "."));
        stream.imbue(std::locale::classic());
        double amount;
        std::string unit;
        if (!(stream >> amount >> unit)) return;
        unit = lower(unit);
        const double samples = std::floor((unit == "ms" ? device_.sampleRate * amount / 1000 : amount) + 0.5);
        if ((unit != "ms" && unit != "samples") || samples <= 0) return;
        change("delay " + std::to_string(samples), [&](Route& route) { route.delay += samples; });
    }

    void addFilter(const std::string& raw) {
        static const std::regex typePattern("^\\s*ON\\s+([A-Za-z]+)");
        std::smatch match;
        if (!std::regex_search(raw, match, typePattern)) return;
        if (match.str(1) == "IIR") return addIir(match.suffix().str());

        static const std::map<std::string, Biquad> types = {
            {"PK", Biquad::Peak}, {"PEQ", Biquad::Peak}, {"Modal", Biquad::Peak},
            {"LP", Biquad::LowPass}, {"LPQ", Biquad::LowPass}, {"HP", Biquad::HighPass}, {"HPQ", Biquad::HighPass},
            {"BP", Biquad::BandPass}, {"NO", Biquad::Notch}, {"AP", Biquad::AllPass},
            {"LS", Biquad::LowShelf}, {"LSC", Biquad::LowShelf}, {"HS", Biquad::HighShelf}, {"HSC", Biquad::HighShelf}};
        const std::string name = match.str(1);
        const auto type = types.find(name);
        if (type == types.end()) return;

        static const std::regex frequencyPattern("\\s+Fc\\s*([-+0-9.eE]+)\\s*H\\s*z");
        static const std::regex gainPattern("\\s+Gain\\s*([-+0-9.eE]+)\\s*dB");
        static const std::regex qPattern("\\s+Q\\s*([-+0-9.eE]+)");
        static const std::regex bandwidthPattern("\\s+BW\\s+Oct\\s*([-+0-9.eE]+)");
        static const std::regex slopePattern("^\\s*([-+0-9.eE]+)\\s*dB");
        // Commas are decimal marks; non-breaking spaces separate thousands in some locales.
        const std::string text = replaceAll(replaceAll(match.suffix().str(), ",", "."), "\xC2\xA0", "");

        BiquadSettings s;
        s.type = type->second;
        const bool shelf = s.type == Biquad::LowShelf || s.type == Biquad::HighShelf;
        if (!std::regex_search(text, match, frequencyPattern)) return;
        const std::string frequency = match.str(1);
        s.frequency = toNumber(frequency);
        // Room EQ Wizard writes 1.000 Hz for one kilohertz.
        if (frequency.size() >= 5 && frequency.find_first_of("eE") == std::string::npos && frequency[frequency.size() - 4] == '.') {
            s.frequency *= 1000;
        }
        if (std::regex_search(text, match, gainPattern)) {
            if (shelf || s.type == Biquad::Peak) s.gainDb = toNumber(match.str(1));
        } else if (shelf || s.type == Biquad::Peak) {
            return;
        }
        if (std::regex_search(text, match, qPattern)) s.width = toNumber(match.str(1));
        if (!shelf && std::regex_search(text, match, bandwidthPattern)) {
            s.width = toNumber(match.str(1));
            s.widthIsBandwidth = true;
        }
        if (shelf && std::regex_search(text, match, slopePattern)) {
            s.width = toNumber(match.str(1));
            s.widthIsBandwidth = true;
        }
        if (s.width == 0) {
            if (s.type == Biquad::Peak || s.type == Biquad::AllPass) return;
            s.width = shelf ? 0.9 : s.type == Biquad::Notch ? 30.0 : std::sqrt(0.5);
            s.widthIsBandwidth = shelf;
        } else if (shelf) {
            if (s.widthIsBandwidth) s.width /= 12;
            s.cornerFrequency = name.back() != 'C';
        }
        if ((shelf || s.type == Biquad::Peak) && s.gainDb == 0) return;
        const Section section = designBiquad(s, device_.sampleRate);
        change("filter" + name + text, [&](Route& route) { route.sections.push_back(section); });
    }

    void addIir(const std::string& text) {
        static const std::regex orderPattern("\\s*Order\\s+([0-9]+)");
        static const std::regex coefficientPattern("\\s+Coefficients((?: [-+0-9.eE]+)+)");
        std::smatch match;
        if (!std::regex_search(text, match, orderPattern)) return;
        const double parsedOrder = toNumber(match.str(1));
        if (parsedOrder > text.size()) return;  // impossible coefficient count, even before conversion
        const size_t order = static_cast<size_t>(parsedOrder);
        if (order < 1 || !std::regex_search(text, match, coefficientPattern)) return;
        const auto numbers = split(match.str(1), ' ');
        if (numbers.size() != 2 * (order + 1)) return;
        Section section;
        const double a0 = toNumber(numbers[order + 1]);
        if (a0 == 0) return;
        for (size_t i = 0; i <= order; ++i) {
            section.b.push_back(toNumber(numbers[i]) / a0);
            section.a.push_back(toNumber(numbers[order + 1 + i]) / a0);
        }
        change("iir" + match.str(1), [&](Route& route) { route.sections.push_back(section); });
    }

    void addGraphicEq(const std::string& raw) {
        const std::string value = raw.find('.') == std::string::npos ? replaceAll(raw, ",", ".") : raw;
        std::vector<double> numbers;
        for (size_t at = 0; (at = value.find_first_of(kNumberCharacters, at)) != std::string::npos;) {
            const size_t end = std::min(value.size(), value.find_first_not_of(kNumberCharacters, at));
            numbers.push_back(toNumber(value.substr(at, end - at)));
            at = end;
        }
        GainNodes nodes;
        for (size_t i = 0; i + 1 < numbers.size(); i += 2) nodes.emplace_back(numbers[i], numbers[i + 1]);
        std::stable_sort(nodes.begin(), nodes.end(), [](const auto& a, const auto& b) { return a.first < b.first; });
        if (std::all_of(nodes.begin(), nodes.end(), [](const auto& node) { return node.second == 0; })) return;
        addImpulse("graphiceq" + value, [&] { return graphicEqImpulse(nodes, device_.sampleRate); });
    }

    // Left and right usually share a curve; design it once.
    template <typename Design>
    void addImpulse(const std::string& signature, Design&& design) {
        if (selected_.empty()) return;
        auto& cached = impulses_[signature];
        if (!cached) cached = std::make_shared<const std::vector<double>>(design());
        change(signature, [&](Route& route) { route.impulses.push_back({cached}); });
    }
    std::map<std::string, std::shared_ptr<const std::vector<double>>> impulses_;

    void addConvolution(const std::filesystem::path& path) {
        std::ifstream stream(path, std::ios::binary);
        const std::vector<char> bytes((std::istreambuf_iterator<char>(stream)), std::istreambuf_iterator<char>());
        drwav wav;
        if (bytes.empty() || !drwav_init_memory(&wav, bytes.data(), bytes.size(), nullptr)) {
            // Equalizer APO reads more formats than WAV; it also carries on without a missing file.
            if (!bytes.empty()) problem("A convolution file is not a WAV file and cannot be undone.");
            return;
        }
        const size_t channels = wav.channels, frames = static_cast<size_t>(wav.totalPCMFrameCount);
        const double rate = wav.sampleRate;
        std::vector<float> samples(frames * channels);
        const bool complete = drwav_read_pcm_frames_f32(&wav, frames, samples.data()) == frames;
        drwav_uninit(&wav);
        // Equalizer APO skips impulse responses made for another sample rate.
        if (!complete || frames == 0 || std::abs(rate - device_.sampleRate) > 1) return;
        std::error_code error;
        const auto stamp = static_cast<long long>(std::filesystem::last_write_time(path, error).time_since_epoch().count());
        const auto selected = selected_;
        for (size_t i = 0; i < selected.size(); ++i) {
            const size_t channel = i % channels;
            selected_ = {selected[i]};
            addImpulse("convolution " + std::to_string(std::filesystem::hash_value(path)) + ' ' + std::to_string(stamp) + ' ' + std::to_string(channel), [&] {
                std::vector<double> taps(frames);
                for (size_t k = 0; k < frames; ++k) taps[k] = samples[k * channels + channel];
                return taps;
            });
        }
        selected_ = selected;
    }

    void copyChannels(const std::string& value) {
        // All assignments see the same inputs. New channel names exist only after this line.
        std::vector<std::pair<std::string, Route>> outputs;
        for (const auto& assignment : split(value, ' ')) {
            const auto sides = split(assignment, '=');
            if (sides.size() != 2) continue;
            Route result;
            int contributions = 0;
            for (const auto& term : split(sides[1], '+')) {
                const auto factors = split(term, '*');
                if (factors.empty() || factors.size() > 2) continue;
                const bool constant = factors.size() == 1 && (factors[0] == "0" || factors[0].find('.') != std::string::npos);
                const std::string factorText = factors.size() == 2 || constant ? factors[0] : "1";
                const std::string unit = factorText.size() > 2 ? lower(factorText.substr(factorText.size() - 2)) : "";
                const double number = toNumber(factorText);
                const double factor = unit == "db" ? std::pow(10, number / 20) : number;
                const int source = constant ? -1 : channelIndex(factors.back());
                if (factor == 0) continue;
                if (source >= 0 && routes_[source].source < 0 && !routes_[source].mixed) continue;
                if (++contributions > 1 || source < 0) {
                    result.mixed = true;
                    continue;
                }
                result = routes_[static_cast<size_t>(source)];
                if (factor != 1) {
                    result.gain *= factor;
                    result.signature += "factor " + factorText + '\n';
                }
            }
            const int target = channelIndex(sides[0]);
            outputs.emplace_back(target < 0 ? sides[0] : names_[target], std::move(result));
        }
        for (auto& [name, result] : outputs) {
            const auto target = std::find(names_.begin(), names_.end(), name);
            if (target == names_.end()) {
                names_.push_back(name);
                routes_.push_back(std::move(result));
            } else {
                routes_[target - names_.begin()] = std::move(result);
            }
        }
    }
};

// ---- Designing the inverse ----------------------------------------------------------------------

struct Design {
    std::vector<double> taps;          // empty when the equalizer has no usable inverse
    size_t delay = 0;                  // samples by which the undone audio still lags
    bool levelsRestored = true;
    bool waveformRestored = true;
    bool complete = true;              // false when the filter had to be cut short
};

Design designUndo(const Route& route, double sampleRate, size_t size) {
    const RealFft fft(size);
    std::vector<double> chain(size, 0.0);
    chain[0] = std::abs(route.gain);
    for (const auto& section : route.sections) section.run(chain);
    fft.forward(chain);
    for (const auto& impulse : route.impulses) {
        std::vector<double> spectrum(*impulse.taps);
        spectrum.resize(size, 0.0);
        fft.forward(spectrum);
        multiplySpectra(chain, spectrum);
    }
    double energy = 0;
    for (const double value : chain) energy += value * value;
    // A silent or unstable chain has no usable inverse. Check the IEEE exponent directly
    // because some builds use -ffast-math, which can optimize away std::isfinite.
    uint64_t bits;
    std::memcpy(&bits, &energy, sizeof(bits));
    if (energy == 0 || (bits >> 52 & 0x7ff) == 0x7ff) return {};

    // The filters of an equalizer are minimum phase, so inverting the magnitude and deriving the
    // phase from it restores the waveform, and restores levels even where that does not hold.
    std::vector<double> undo(size, 0.0);
    const auto logMagnitude = [](double re, double im) { return 0.5 * std::log(std::max(re * re + im * im, 1e-60)); };
    undo[0] = logMagnitude(chain[0], 0);
    undo[1] = logMagnitude(chain[1], 0);
    double loudest = std::max(undo[0], undo[1]);
    for (size_t i = 2; i < size; i += 2) loudest = std::max(loudest, undo[i] = logMagnitude(chain[i], chain[i + 1]));
    const double floor = loudest - kMaxRestoreDb * kNepersPerDb;
    for (size_t i = 0; i < size; i += i < 2 ? 1 : 2) undo[i] = -std::max(undo[i], floor);
    foldCepstrum(fft, undo);
    undo[0] = std::exp(undo[0]);
    undo[1] = std::exp(undo[1]);
    for (size_t i = 2; i < size; i += 2) {
        const double magnitude = std::exp(undo[i]), phase = undo[i + 1];
        undo[i] = magnitude * std::cos(phase);
        undo[i + 1] = magnitude * std::sin(phase);
    }
    fft.inverse(undo);

    // Drop the inaudible end of the filter. One that rings for longer, like the inverse of a
    // subsonic filter, has to fade out: cutting it off would disturb the whole bass range.
    Design design;
    energy = 0;
    for (const double tap : undo) energy += tap * tap;
    size_t length = size / 2;
    double tail = 0;
    while (length > 1 && tail + undo[length - 1] * undo[length - 1] < 1e-10 * energy) {
        --length;
        tail += undo[length] * undo[length];
    }
    design.complete = length < size / 2;
    if (!design.complete) {
        for (size_t i = length / 2; i < length; ++i) undo[i] *= 0.5 + 0.5 * std::cos(2 * kPi * (i - length / 2) / length);
    }
    undo.resize(length);

    // The equalizer followed by its inverse should be a single impulse. Whatever else is left is
    // what this filter cannot undo.
    std::vector<double> check(undo);
    check.resize(size, 0.0);
    fft.forward(check);
    multiplySpectra(chain, check);
    for (size_t i = 2; i < size; i += 2) {
        const double hz = i / 2 * sampleRate / size;
        if (hz < 20 || hz > std::min(20000.0, sampleRate * 0.45)) continue;
        if (std::abs(logMagnitude(chain[i], chain[i + 1])) > 0.5 * kNepersPerDb) design.levelsRestored = false;
    }
    fft.inverse(chain);
    const auto peak = std::max_element(chain.begin(), chain.end(), [](double a, double b) { return std::abs(a) < std::abs(b); });
    design.delay = static_cast<size_t>(peak - chain.begin());
    energy = 0;
    for (const double value : chain) energy += value * value;
    design.waveformRestored = energy - *peak * *peak < 1e-4 * energy;

    // The minimum-phase design ignores the polarity of the equalizer; the peak still carries it.
    if ((*peak < 0) != (route.gain < 0)) for (double& tap : undo) tap = -tap;
    design.taps = std::move(undo);
    return design;
}

Design designUndo(const Route& route, const EqualizerDevice& device) {
    size_t size = 131072;
    while (size < 131072 * device.sampleRate / 50000) size *= 2;
    for (const auto& impulse : route.impulses) while (size < 4 * impulse.taps->size() && size < (size_t{1} << 21)) size *= 2;
    Design design = designUndo(route, device.sampleRate, size);
    // The inverse of a narrow cut in the deep bass rings for seconds. Longer filters cost more to
    // run, so use one only where it makes the difference.
    for (int step = 0; step < 2 && !design.complete && !design.levelsRestored && !device.isCancelled(); ++step) {
        size *= 2;
        Design longer = designUndo(route, device.sampleRate, size);
        if (longer.levelsRestored) return longer;
    }
    return design;
}

std::shared_ptr<const EqualizerUndoPlan::Filter> prepareFilter(const std::vector<double>& taps, size_t leadingZeros, size_t blockSize) {
    auto filter = std::make_shared<EqualizerUndoPlan::Filter>();
    std::vector<double> delayed(leadingZeros, 0.0);
    delayed.insert(delayed.end(), taps.begin(), taps.end());
    const size_t blocks = (delayed.size() + blockSize - 1) / blockSize;
    delayed.resize(blocks * blockSize, 0.0);
    filter->blockSize = blockSize;
    filter->length = leadingZeros + taps.size();
    filter->head.assign(delayed.begin(), delayed.begin() + static_cast<std::ptrdiff_t>(std::min(blockSize, filter->length)));
    const RealFft fft(2 * blockSize);
    const size_t bins = blockSize + 1;
    filter->partitions.resize((blocks - 1) * 2 * bins);
    for (size_t block = 1; block < blocks; ++block) {
        std::vector<double> spectrum(delayed.begin() + static_cast<std::ptrdiff_t>(block * blockSize),
            delayed.begin() + static_cast<std::ptrdiff_t>((block + 1) * blockSize));
        spectrum.resize(2 * blockSize, 0.0);
        fft.forward(spectrum);
        float* const re = filter->partitions.data() + (block - 1) * 2 * bins;
        float* const im = re + bins;
        re[0] = static_cast<float>(spectrum[0]);
        re[blockSize] = static_cast<float>(spectrum[1]);
        for (size_t k = 1; k < blockSize; ++k) {
            re[k] = static_cast<float>(spectrum[2 * k]);
            im[k] = static_cast<float>(spectrum[2 * k + 1]);
        }
    }
    return filter;
}

}  // namespace

std::shared_ptr<const EqualizerUndoPlan> planEqualizerUndo(
    const EqualizerDevice& device, const std::shared_ptr<const EqualizerUndoPlan>& previous) {
    auto plan = std::make_shared<EqualizerUndoPlan>();
    ConfigReader reader(device);
    std::vector<Route> routes(device.channelCount);
    for (uint32_t c = 0; c < device.channelCount; ++c) routes[c].source = static_cast<int>(c);
    if (device.preMixInstalled) routes = reader.run(ConfigReader::Stage::PreMix, std::move(routes));
    if (device.postMixInstalled) routes = reader.run(ConfigReader::Stage::PostMix, std::move(routes));
    plan->problems = reader.problems();
    plan->busy = reader.busy();

    plan->active = !plan->problems.empty();
    plan->signature = std::to_string(device.sampleRate) + " Hz " + std::to_string(device.channelMask) + '\n';
    for (const auto& text : plan->problems) plan->signature += text + '\n';
    for (uint32_t c = 0; c < device.channelCount; ++c) {
        const Route& route = routes[c];
        plan->active |= route.mixed || route.source != static_cast<int>(c) || !route.signature.empty();
        plan->signature += std::to_string(route.source) + (route.mixed ? " mixed\n" : "\n") + route.signature;
    }
    if (previous && previous->signature == plan->signature) return previous;
    if (!plan->active || !reader.understood() || device.isCancelled()) return plan;

    // Find a recorded channel for every original one, preferring the channel itself.
    std::vector<int> carriers(device.channelCount, -1);
    std::vector<uint32_t> lost, invalid, muffled, shifted, late;
    double latest = 0;
    for (uint32_t c = 0; c < device.channelCount; ++c) {
        for (uint32_t offset = 0; offset < device.channelCount && carriers[c] < 0; ++offset) {
            const uint32_t x = (c + offset) % device.channelCount;
            if (!routes[x].mixed && routes[x].source == static_cast<int>(c) && routes[x].gain != 0) carriers[c] = static_cast<int>(x);
        }
        if (carriers[c] < 0) lost.push_back(c);
    }
    const auto report = [&](const std::vector<uint32_t>& channels, const char* text) {
        if (!channels.empty()) plan->problems.push_back(reader.describe(channels, text));
    };
    report(lost, "Copy mixes or drops channels, which cannot be undone.");
    if (lost.size() == device.channelCount) return plan;

    std::map<std::string, Design> designs;
    for (uint32_t c = 0; c < device.channelCount; ++c) {
        if (carriers[c] < 0) continue;
        const Route& route = routes[static_cast<size_t>(carriers[c])];
        auto at = designs.find(route.signature);
        if (at == designs.end()) at = designs.emplace(route.signature, route.signature.empty() ? Design{} : designUndo(route, device)).first;
        if (!route.signature.empty() && at->second.taps.empty()) {
            invalid.push_back(c);
            carriers[c] = -1;
            continue;
        }
        latest = std::max(latest, route.delay + static_cast<double>(at->second.delay));
        if (!at->second.levelsRestored) muffled.push_back(c);
        else if (!at->second.waveformRestored) shifted.push_back(c);
    }
    report(invalid, "A silent or invalid filter cannot be undone.");
    if (lost.size() + invalid.size() == device.channelCount) return plan;
    report(muffled, "Some frequencies are cut too deeply to restore.");
    report(shifted, "Phase shifts remain; levels are restored.");

    const size_t blockSize = EqualizerUndo::blockSizeFor(device.sampleRate);
    plan->channels.resize(device.channelCount);
    bool changesAudio = false;
    std::map<std::string, std::shared_ptr<const EqualizerUndoPlan::Filter>> filters;
    for (uint32_t c = 0; c < device.channelCount; ++c) {
        auto& channel = plan->channels[c];
        channel.source = carriers[c] < 0 ? c : static_cast<uint32_t>(carriers[c]);
        if (channel.source != c) changesAudio = true;
        if (carriers[c] < 0) continue;
        const Route& route = routes[channel.source];
        const Design& design = designs.at(route.signature);
        // Channels that Equalizer APO delays less wait for the latest one, which realigns them.
        double wait = latest - route.delay - static_cast<double>(design.delay);
        if (wait > kMaxAlignSeconds * device.sampleRate) {
            late.push_back(c);
            wait = 0;
        }
        if (route.signature.empty() && wait == 0) continue;
        auto& filter = filters[route.signature + "wait " + std::to_string(wait)];
        if (!filter) {
            filter = prepareFilter(design.taps.empty() ? std::vector<double>{1.0} : design.taps, static_cast<size_t>(wait), blockSize);
        }
        channel.filter = filter;
        changesAudio = true;
    }
    report(late, "The delay is too long to realign with the other channels.");
    // An unsupported effect alone leaves only identity routes, with nothing to undo.
    if (!changesAudio) plan->channels.clear();
    return plan;
}

// ---- Running the inverse ------------------------------------------------------------------------

size_t EqualizerUndo::blockSizeFor(double sampleRate) {
    return sampleRate > 50000 ? 1024 : 512;
}

void EqualizerUndo::configure(uint32_t channelCount, double sampleRate) {
    channelCount_ = channelCount;
    blockSize_ = blockSizeFor(sampleRate);
    position_ = ringSize_ = newest_ = silentBlocks_ = 0;
    blockHasSound_ = false;
    inputs_.assign(channelCount, {});
    current_ = {};
    next_ = {};
    fadePosition_ = fadeLength_ = 0;
    rendered_.assign(blockSize_, 0.0f);
    faded_.assign(blockSize_, 0.0f);
    scratch_.assign(2 * blockSize_, 0.0);
    std::lock_guard<std::mutex> lock(pendingMutex_);
    pending_.reset();
    hasPending_ = false;
}

void EqualizerUndo::setPlan(std::shared_ptr<const EqualizerUndoPlan> plan) {
    std::lock_guard<std::mutex> lock(pendingMutex_);
    pending_ = std::move(plan);
    hasPending_ = true;
}

void EqualizerUndo::beginPendingPlan() {
    if (fadeLength_ != 0) return;  // finish the running crossfade first
    Voice voice;
    {
        std::lock_guard<std::mutex> lock(pendingMutex_);
        if (!hasPending_) return;
        voice.plan = std::move(pending_);
        hasPending_ = false;
    }
    if (voice.plan && (voice.plan->channels.size() != channelCount_ ||
        std::any_of(voice.plan->channels.begin(), voice.plan->channels.end(), [&](const auto& channel) {
            return channel.filter && channel.filter->blockSize != blockSize_;
        }))) voice.plan.reset();
    if (voice.plan == current_.plan) return;

    if (!current_.plan) {
        // Nothing was recorded for filtering until now.
        position_ = newest_ = ringSize_ = silentBlocks_ = 0;
        blockHasSound_ = false;
        for (auto& input : inputs_) {
            input.samples.assign(2 * blockSize_, 0.0f);
            input.spectra.clear();
        }
    }
    size_t partitions = kMinimumHistory;
    const size_t stride = 2 * (blockSize_ + 1);
    if (voice.plan) for (const auto& channel : voice.plan->channels) {
        if (channel.filter) partitions = std::max(partitions, channel.filter->partitions.size() / stride);
    }
    if (partitions > ringSize_) {
        for (auto& input : inputs_) {
            std::vector<float> spectra(partitions * stride, 0.0f);
            for (size_t age = 0; age < ringSize_; ++age) {
                const float* from = input.spectra.data() + (newest_ + ringSize_ - age) % ringSize_ * stride;
                std::copy(from, from + stride, spectra.data() + (partitions - 1 - age) * stride);
            }
            input.spectra = std::move(spectra);
        }
        ringSize_ = partitions;
        newest_ = partitions - 1;
    }
    next_ = std::move(voice);
    computeTails(next_);
    fadePosition_ = 0;
    fadeLength_ = 2 * blockSize_;
}

// y += h * x for spectra stored as all real parts, then all imaginary parts.
// A function of its own because MSVC does not vectorize this loop inside computeTails.
static void multiplyAdd(const float* hr, const float* xr, size_t bins, float* yr, float* yi) {
    const float *hi = hr + bins, *xi = xr + bins;
    for (size_t k = 0; k < bins; ++k) {
        yr[k] += hr[k] * xr[k] - hi[k] * xi[k];
        yi[k] += hr[k] * xi[k] + hi[k] * xr[k];
    }
}

void EqualizerUndo::computeTails(Voice& voice) {
    if (!voice.plan) return;
    voice.tails.resize(channelCount_);
    const size_t bins = blockSize_ + 1, stride = 2 * bins;
    const RealFft fft(2 * blockSize_);
    auto& re = sumRe_;
    auto& im = sumIm_;
    auto& block = scratch_;
    for (uint32_t c = 0; c < channelCount_; ++c) {
        auto& tail = voice.tails[c];
        tail.assign(blockSize_, 0.0f);
        const auto& channel = voice.plan->channels[c];
        if (!channel.filter || channel.filter->partitions.empty()) continue;
        re.assign(bins, 0.0f);
        im.assign(bins, 0.0f);
        const auto& input = inputs_[channel.source];
        const size_t partitions = channel.filter->partitions.size() / stride;
        for (size_t p = 0; p < partitions; ++p) {
            multiplyAdd(channel.filter->partitions.data() + p * stride,
                input.spectra.data() + (newest_ + ringSize_ - p) % ringSize_ * stride, bins, re.data(), im.data());
        }
        block[0] = re[0];
        block[1] = re[blockSize_];
        for (size_t k = 1; k < blockSize_; ++k) {
            block[2 * k] = re[k];
            block[2 * k + 1] = im[k];
        }
        fft.inverse(block);
        for (size_t i = 0; i < blockSize_; ++i) tail[i] = static_cast<float>(block[blockSize_ + i]);
    }
}

void EqualizerUndo::finishBlock() {
    position_ = 0;
    silentBlocks_ = blockHasSound_ ? 0 : silentBlocks_ + 1;
    blockHasSound_ = false;
    // Once silence has filled the whole history there is nothing left to compute.
    if (silentBlocks_ > ringSize_ + 1) return;

    const size_t bins = blockSize_ + 1;
    const RealFft fft(2 * blockSize_);
    auto& block = scratch_;
    newest_ = (newest_ + 1) % ringSize_;
    for (auto& input : inputs_) {
        std::copy(input.samples.begin(), input.samples.end(), block.begin());
        fft.forward(block);
        float* const re = input.spectra.data() + newest_ * 2 * bins;
        float* const im = re + bins;
        re[0] = static_cast<float>(block[0]);
        re[blockSize_] = static_cast<float>(block[1]);
        im[0] = im[blockSize_] = 0.0f;
        for (size_t k = 1; k < blockSize_; ++k) {
            re[k] = static_cast<float>(block[2 * k]);
            im[k] = static_cast<float>(block[2 * k + 1]);
        }
        const auto middle = input.samples.begin() + static_cast<std::ptrdiff_t>(blockSize_);
        std::copy(middle, input.samples.end(), input.samples.begin());
    }
    computeTails(current_);
    if (fadeLength_ != 0) computeTails(next_);
}

void EqualizerUndo::render(const Voice& voice, uint32_t channel, size_t count, float* output) const {
    const auto* route = voice.plan ? &voice.plan->channels[channel] : nullptr;
    const float* const now = inputs_[route ? route->source : channel].samples.data() + blockSize_ + position_;
    if (!route || !route->filter) {
        std::copy(now, now + count, output);
        return;
    }
    const float* const tail = voice.tails[channel].data() + position_;
    std::copy(tail, tail + count, output);
    const auto& head = route->filter->head;
    for (size_t k = 0; k < head.size(); ++k) {
        const float tap = head[k];
        const float* const input = now - k;
        for (size_t i = 0; i < count; ++i) output[i] += tap * input[i];
    }
}

bool EqualizerUndo::running() {
    beginPendingPlan();
    return current_.plan || fadeLength_ != 0;
}

void EqualizerUndo::process(float* interleaved, size_t frames) {
    if (channelCount_ == 0 || interleaved == nullptr || !running()) return;

    for (size_t done = 0; done < frames;) {
        size_t count = std::min(frames - done, blockSize_ - position_);
        // Finish the fade exactly, so later samples never use the outgoing filter.
        if (fadeLength_ != 0) count = std::min(count, fadeLength_ - fadePosition_);
        float* const block = interleaved + done * channelCount_;
        const bool sound = std::any_of(block, block + count * channelCount_, [](float value) { return value != 0; });
        blockHasSound_ |= sound;
        if (blockHasSound_ || fadeLength_ != 0 || silentBlocks_ <= ringSize_ + 1) {
            for (uint32_t c = 0; c < channelCount_; ++c) {
                float* const samples = inputs_[c].samples.data() + blockSize_ + position_;
                for (size_t i = 0; i < count; ++i) samples[i] = block[i * channelCount_ + c];
            }
            for (uint32_t c = 0; c < channelCount_; ++c) {
                render(current_, c, count, rendered_.data());
                if (fadeLength_ != 0) {
                    render(next_, c, count, faded_.data());
                    for (size_t i = 0; i < count; ++i) {
                        const float t = static_cast<float>(fadePosition_ + i) / static_cast<float>(fadeLength_);
                        rendered_[i] += (faded_[i] - rendered_[i]) * t;
                    }
                }
                for (size_t i = 0; i < count; ++i) block[i * channelCount_ + c] = rendered_[i];
            }
        }
        position_ += count;
        done += count;
        if (fadeLength_ != 0 && (fadePosition_ += count) >= fadeLength_) {
            current_ = std::move(next_);
            next_ = {};
            fadeLength_ = 0;
            if (!current_.plan) return;  // the rest of the packet passes through unchanged
        }
        if (position_ == blockSize_) finishBlock();
    }
}

}  // namespace Prism::Capture
