// Mac capture, window lookup and paste use the permissions of the running app.
#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Metal/Metal.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>

#include <node_api.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace {

// Both capture APIs supply 48 kHz float PCM. Index a short stereo ring by the host
// clock so a late callback, Bluetooth latency or a missed timer tick cannot shift a track.
constexpr int kRate = 48000;
constexpr int kBlock = 960;

struct Stereo {
  float l = 0, r = 0;
};

int64_t sampleIndex(CMTime pts) {
  return CMTimeConvertScale(pts, kRate, kCMTimeRoundingMethod_Default).value;
}

// The capture queue maps both screen and audio timestamps onto one continuous movie.
struct RecordingClock {
  CMTime pausedAt = kCMTimeInvalid;
  CMTime resumedAt = kCMTimeZero;
  CMTime skipped = kCMTimeZero;

  bool paused() const { return CMTIME_IS_VALID(pausedAt); }

  CMTime movieTime(CMTime host) const {
    return CMTimeSubtract(paused() ? CMTimeMinimum(host, pausedAt) : host, skipped);
  }
};

class AudioTrack {
 public:
  bool received = false;
  float gain = 1;
  std::atomic<float> target{1};
  std::atomic<float> level{0};

  // Accept mono and stereo, with either one interleaved buffer or one buffer per channel.
  bool push(CMSampleBufferRef sample, CMTime pts, const RecordingClock& clock) {
    // Capture devices can send empty markers at startup or during a route change.
    if (!CMSampleBufferDataIsReady(sample) || CMSampleBufferGetNumSamples(sample) <= 0) return true;
    const auto* fmt = CMSampleBufferGetFormatDescription(sample);
    const auto* audio = fmt ? CMAudioFormatDescriptionGetStreamBasicDescription(fmt) : nullptr;
    if (!audio || audio->mSampleRate != kRate || audio->mFormatID != kAudioFormatLinearPCM ||
        !(audio->mFormatFlags & kAudioFormatFlagIsFloat) || audio->mBitsPerChannel != 32 ||
        !CMTIME_IS_NUMERIC(pts)) return false;
    size_t size = 0;
    CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, &size, nullptr, 0, nullptr, nullptr, 0, nullptr);
    if (size < sizeof(AudioBufferList)) return false;
    storage.resize(size);
    auto* buffers = reinterpret_cast<AudioBufferList*>(storage.data());
    CMBlockBufferRef retained = nullptr;
    if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, nullptr, buffers,
        size, nullptr, nullptr, 0, &retained) != noErr || !buffers->mNumberBuffers) {
      if (retained) CFRelease(retained);
      return false;
    }
    const AudioBuffer& a = buffers->mBuffers[0];
    const AudioBuffer& b = buffers->mNumberBuffers > 1 ? buffers->mBuffers[1] : a;
    size_t count = CMSampleBufferGetNumSamples(sample);
    const float* left = static_cast<float*>(a.mData);
    const float* right = static_cast<float*>(b.mData);
    bool valid = left && right && a.mNumberChannels && b.mNumberChannels &&
      a.mDataByteSize >= count * a.mNumberChannels * sizeof(float) &&
      b.mDataByteSize >= count * b.mNumberChannels * sizeof(float);
    if (valid) {
      if (left == right && a.mNumberChannels > 1) right++;
      // A callback may straddle either edge of a break. Save only its live samples,
      // including a late buffer from just before Pause.
      const int64_t host = sampleIndex(pts);
      const int64_t first = std::max<int64_t>(0, sampleIndex(clock.resumedAt) - host);
      if (clock.paused()) count = std::clamp<int64_t>(sampleIndex(clock.pausedAt) - host, 0, count);
      int64_t t = host - sampleIndex(clock.skipped) + first;
      for (size_t i = first; i < count; i++, t++) {
        auto& slot = ring[t % ring.size()];
        slot = { t, { left[i * a.mNumberChannels], right[i * b.mNumberChannels] } };
      }
      received = true;
    }
    if (retained) CFRelease(retained);
    return valid;
  }

  // Ramp gain over one block and report the peak after attenuation on a 48 dB scale.
  void mix(float* output, int64_t start, int count) {
    const float end = target.load();
    const float step = (end - gain) / count;
    float peak = 0;
    for (int i = 0; i < count; ++i) {
      gain += step;
      const auto& slot = ring[(start + i) % ring.size()];
      if (slot.time != start + i) continue;
      float l = slot.value.l * gain, r = slot.value.r * gain;
      peak = std::max({peak, std::abs(l), std::abs(r)});
      output[i * 2] += l;
      output[i * 2 + 1] += r;
    }
    gain = end;
    level.store(peak > 0 ? std::clamp(1.f + 20.f * std::log10(peak) / 48.f, 0.f, 1.f) : 0);
  }

 private:
  std::vector<uint8_t> storage;
  struct Slot { int64_t time = -1; Stereo value; };
  std::vector<Slot> ring = std::vector<Slot>(kRate * 2);
};

// Creates an interleaved 48 kHz stereo Float32 CMSampleBuffer ready for AVAssetWriter AAC input.
CMSampleBufferRef createPcmSampleBuffer(const float* interleaved, size_t frames, CMTime pts) {
  AudioStreamBasicDescription asbd{};
  asbd.mSampleRate = 48000.0;
  asbd.mFormatID = kAudioFormatLinearPCM;
  asbd.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  asbd.mBytesPerPacket = 8;
  asbd.mFramesPerPacket = 1;
  asbd.mBytesPerFrame = 8;
  asbd.mChannelsPerFrame = 2;
  asbd.mBitsPerChannel = 32;

  CMAudioFormatDescriptionRef formatDesc = nullptr;
  if (CMAudioFormatDescriptionCreate(kCFAllocatorDefault, &asbd, 0, nullptr, 0, nullptr, nullptr, &formatDesc) != noErr) {
    return nullptr;
  }

  size_t byteSize = frames * 8;
  CMBlockBufferRef blockBuf = nullptr;
  if (CMBlockBufferCreateWithMemoryBlock(kCFAllocatorDefault, nullptr, byteSize, kCFAllocatorDefault,
                                         nullptr, 0, byteSize, kCMBlockBufferAssureMemoryNowFlag, &blockBuf) != noErr) {
    CFRelease(formatDesc);
    return nullptr;
  }
  CMBlockBufferReplaceDataBytes(interleaved, blockBuf, 0, byteSize);

  CMSampleBufferRef sampleBuf = nullptr;
  OSStatus st = CMAudioSampleBufferCreateWithPacketDescriptions(
      kCFAllocatorDefault, blockBuf, true, nullptr, nullptr, formatDesc,
      static_cast<CMItemCount>(frames), pts, nullptr, &sampleBuf);
  CFRelease(blockBuf);
  CFRelease(formatDesc);
  return st == noErr ? sampleBuf : nullptr;
}

}  // namespace

// ---------- Objective-C ScreenCaptureKit + VideoToolbox Recording Session ----------

@interface DictatorNativeRecorder : NSObject <SCStreamOutput, SCStreamDelegate, AVCaptureAudioDataOutputSampleBufferDelegate>
@property (nonatomic, strong) AVAssetWriter* writer;
@property (nonatomic, strong) AVAssetWriterInput* videoInput;
@property (nonatomic, strong) AVAssetWriterInputPixelBufferAdaptor* pixelAdaptor;
@property (nonatomic, strong) AVAssetWriterInput* audioInput;
@property (nonatomic, strong) NSMutableArray<SCStream*>* streams;
@property (nonatomic, strong) AVCaptureSession* micSession;
@property (nonatomic, strong) CIContext* ciContext;
@property (nonatomic, strong) dispatch_queue_t videoQueue;
@property (nonatomic, strong) dispatch_source_t audioMixTimer;
@property (nonatomic, strong) dispatch_source_t compositeTimer;
@property (atomic, copy) NSString* lastError;
@end

@implementation DictatorNativeRecorder {
  std::atomic<bool> _running;
  BOOL _multiDirty;
  BOOL _wantsSystemAudio;
  BOOL _isMultiScreen;
  int _cols;
  int _rows;
  int _cellWidth;
  int _cellHeight;
  int _canvasWidth;
  int _canvasHeight;
  int _fps;
  CMTime _startPts;
  CMTime _lastVideoPts;
  RecordingClock _clock;
  int64_t _audioSamplesWritten;
  AudioTrack _mic, _system;

  std::mutex _previewMu;
  std::vector<CVPixelBufferRef> _latestBuffers;
  CVPixelBufferRef _latestPreviewBuffer;
}

- (instancetype)init {
  self = [super init];
  if (self) {
    _running.store(false);
    _startPts = kCMTimeInvalid;
    _lastVideoPts = kCMTimeInvalid;
    _streams = [NSMutableArray array];
    _videoQueue = dispatch_queue_create("com.the.dictator.native.video", DISPATCH_QUEUE_SERIAL);
    id<MTLDevice> mtlDevice = MTLCreateSystemDefaultDevice();
    if (mtlDevice) {
      _ciContext = [CIContext contextWithMTLDevice:mtlDevice
                                           options:@{kCIContextUseSoftwareRenderer: @NO, kCIContextCacheIntermediates: @NO}];
    } else {
      _ciContext = [CIContext contextWithOptions:nil];
    }
  }
  return self;
}

- (void)dealloc {
  for (CVPixelBufferRef buf : _latestBuffers) {
    if (buf) CVPixelBufferRelease(buf);
  }
  if (_latestPreviewBuffer) CVPixelBufferRelease(_latestPreviewBuffer);
}

- (void)setMicGain:(float)mic systemGain:(float)sys {
  _mic.target.store(std::fmax(0.0f, std::fmin(1.0f, mic)));
  _system.target.store(std::fmax(0.0f, std::fmin(1.0f, sys)));
}

// Serialize Pause and Resume with incoming frames and Stop, without blocking the UI.
- (void)setRecordingPaused:(BOOL)paused {
  CMTime now = CMClockGetTime(CMClockGetHostTimeClock());
  dispatch_async(self.videoQueue, ^{
    if (!self->_running.load() || self->_clock.paused() == paused) return;
    if (paused) {
      self->_clock.pausedAt = now;
    } else {
      self->_clock.skipped = CMTimeAdd(self->_clock.skipped, CMTimeSubtract(now, self->_clock.pausedAt));
      self->_clock.resumedAt = now;
      self->_clock.pausedAt = kCMTimeInvalid;
    }
  });
}

- (void)getStatusRunning:(bool*)running
                micLevel:(float*)micLevel
             systemLevel:(float*)sysLevel
                   error:(std::string*)error {
  *running = _running.load();
  *micLevel = _mic.level.load();
  *sysLevel = _system.level.load();
  NSString* message = self.lastError;
  *error = message ? std::string(message.UTF8String) : "";
}

// Scales the most recent captured CVPixelBuffer on the Metal GPU into a small JPEG thumbnail
// ONLY when the floating monitor window asks for a preview frame.
- (NSData*)copyPreviewJpegWithMaxWidth:(int)maxWidth quality:(float)quality {
  CVPixelBufferRef buf = nullptr;
  {
    std::lock_guard<std::mutex> lock(_previewMu);
    if (_latestPreviewBuffer) {
      buf = CVPixelBufferRetain(_latestPreviewBuffer);
    }
  }
  if (!buf) return nil;

  @autoreleasepool {
    CIImage* img = [CIImage imageWithCVPixelBuffer:buf];
    CVPixelBufferRelease(buf);
    CGRect extent = img.extent;
    if (extent.size.width <= 0 || extent.size.height <= 0) return nil;
    CGFloat scale = std::min(1.0, static_cast<double>(maxWidth) / extent.size.width);
    CIImage* scaled = scale < 0.99
                          ? [img imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)]
                          : img;
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    NSData* jpeg = [self.ciContext JPEGRepresentationOfImage:scaled
                                                  colorSpace:cs
                                                     options:@{(id)kCGImageDestinationLossyCompressionQuality: @(quality)}];
    if (cs) CGColorSpaceRelease(cs);
    return jpeg;
  }
}

- (void)updatePreviewBuffer:(CVPixelBufferRef)buf {
  if (!buf) return;
  std::lock_guard<std::mutex> lock(_previewMu);
  if (buf == _latestPreviewBuffer) return;
  if (_latestPreviewBuffer) CVPixelBufferRelease(_latestPreviewBuffer);
  _latestPreviewBuffer = CVPixelBufferRetain(buf);
}

// Composites all active display CVPixelBuffers on the Metal GPU into one hardware CVPixelBuffer.
- (void)compositeMultiScreenAtTime:(CMTime)pts {
  if (!_running.load() || !self.videoInput.isReadyForMoreMediaData) return;

  for (auto frame : _latestBuffers) if (!frame) return;
  CVPixelBufferRef dst = nullptr;
  CVPixelBufferPoolRef pool = self.pixelAdaptor.pixelBufferPool;
  if (!pool || CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &dst) != kCVReturnSuccess || !dst) {
    return;
  }

  @autoreleasepool {
    CIImage* canvas = [[CIImage imageWithColor:[CIColor blackColor]]
        imageByCroppingToRect:CGRectMake(0, 0, _canvasWidth, _canvasHeight)];

    for (size_t i = 0; i < _latestBuffers.size(); ++i) {
      CVPixelBufferRef src = _latestBuffers[i];
      if (!src) continue;
      CIImage* img = [CIImage imageWithCVPixelBuffer:src];
      CGRect ext = img.extent;
      if (ext.size.width <= 0 || ext.size.height <= 0) continue;

      CGFloat scale = std::min(_cellWidth / ext.size.width, _cellHeight / ext.size.height);
      CGFloat w = ext.size.width * scale;
      CGFloat h = ext.size.height * scale;
      int col = static_cast<int>(i) % _cols;
      int row = static_cast<int>(i) / _cols;
      // CoreImage origin is bottom-left; flip row so screen 0 sits top-left.
      CGFloat x = col * _cellWidth + (_cellWidth - w) * 0.5;
      CGFloat y = (_rows - 1 - row) * _cellHeight + (_cellHeight - h) * 0.5;

      CGAffineTransform tx = CGAffineTransformMakeTranslation(x, y);
      tx = CGAffineTransformScale(tx, scale, scale);
      CIImage* placed = [img imageByApplyingTransform:tx];
      canvas = [placed imageByCompositingOverImage:canvas];
    }

    [self.ciContext render:canvas toCVPixelBuffer:dst];
  }

  [self appendFrame:dst atTime:pts];
  _multiDirty = NO;
  CVPixelBufferRelease(dst);
}

// Use the same zero-copy append for a ScreenCaptureKit surface or a Metal composite.
- (void)appendFrame:(CVPixelBufferRef)frame atTime:(CMTime)pts {
  if (!CMTIME_IS_NUMERIC(pts) || !self.videoInput.readyForMoreMediaData) return;
  if (!CMTIME_IS_VALID(_startPts)) {
    _startPts = pts;
    [self.writer startSessionAtSourceTime:pts];
  }
  if (CMTIME_IS_VALID(_lastVideoPts) && CMTimeCompare(pts, _lastVideoPts) <= 0) return;
  if (![self.pixelAdaptor appendPixelBuffer:frame withPresentationTime:pts]) {
    self.lastError = self.writer.error.localizedDescription ?: @"Video encoding stopped.";
    return;
  }
  _lastVideoPts = pts;
  [self updatePreviewBuffer:frame];
}

// Leave 100 ms for capture callbacks. On stop, drain to the exact video boundary.
- (void)mixUntil:(CMTime)end {
  if (!self.audioInput || !CMTIME_IS_VALID(_startPts)) return;
  const int64_t start = sampleIndex(_startPts);
  const int64_t target = sampleIndex(end) - start;
  while (_audioSamplesWritten < target && self.audioInput.readyForMoreMediaData) {
    int count = (int)std::min<int64_t>(kBlock, target - _audioSamplesWritten);
    float pcm[kBlock * 2]{};
    _system.mix(pcm, start + _audioSamplesWritten, count);
    _mic.mix(pcm, start + _audioSamplesWritten, count);
    for (int i = 0; i < count * 2; i++) pcm[i] = std::clamp(pcm[i], -1.f, 1.f);
    CMTime pts = CMTimeAdd(_startPts, CMTimeMake(_audioSamplesWritten, kRate));
    CMSampleBufferRef sample = createPcmSampleBuffer(pcm, count, pts);
    BOOL written = sample && [self.audioInput appendSampleBuffer:sample];
    if (sample) CFRelease(sample);
    if (!written) {
      self.lastError = self.writer.error.localizedDescription ?: @"Audio encoding stopped.";
      return;
    }
    _audioSamplesWritten += count;
  }
}

// Chromium device IDs are private to its origin. A non-default choice must match
// exactly one device by name or ID, otherwise Electron must open it by its original ID.
- (AVCaptureDevice*)resolveMicDeviceWithId:(NSString*)deviceId label:(NSString*)label {
  if (!deviceId.length) return [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
  NSArray<AVCaptureDeviceType>* types;
  if (@available(macOS 14.0, *)) {
    types = @[AVCaptureDeviceTypeMicrophone, AVCaptureDeviceTypeExternal];
  } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    types = @[AVCaptureDeviceTypeBuiltInMicrophone, AVCaptureDeviceTypeExternalUnknown];
#pragma clang diagnostic pop
  }
  auto discovery = [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:types
      mediaType:AVMediaTypeAudio position:AVCaptureDevicePositionUnspecified];
  AVCaptureDevice* match = nil;
  for (AVCaptureDevice* device in discovery.devices) {
    if ([device.uniqueID isEqualToString:deviceId]) return device;
    if (label.length && [device.localizedName isEqualToString:label]) {
      if (match) return nil;
      match = device;
    }
  }
  return match;
}

// Request one known PCM format so AVFoundation handles microphone sample-rate conversion.
- (BOOL)openMicrophone:(NSString*)deviceId label:(NSString*)label {
  AVCaptureDevice* device = [self resolveMicDeviceWithId:deviceId label:label];
  if (!device) return NO;
  AVCaptureDeviceInput* input = [AVCaptureDeviceInput deviceInputWithDevice:device error:nil];
  AVCaptureSession* session = [[AVCaptureSession alloc] init];
  if (!input || ![session canAddInput:input]) return NO;
  [session addInput:input];
  AVCaptureAudioDataOutput* output = [[AVCaptureAudioDataOutput alloc] init];
  output.audioSettings = @{
    AVFormatIDKey: @(kAudioFormatLinearPCM), AVSampleRateKey: @(kRate), AVNumberOfChannelsKey: @1,
    AVLinearPCMBitDepthKey: @32, AVLinearPCMIsFloatKey: @YES, AVLinearPCMIsBigEndianKey: @NO
  };
  [output setSampleBufferDelegate:self queue:self.videoQueue];
  if (![session canAddOutput:output]) return NO;
  [session addOutput:output];
  self.micSession = session;
  [session startRunning];
  return session.running;
}

// Starts a ScreenCaptureKit + AVAssetWriter VideoToolbox recording session asynchronously.
- (void)startWithDisplayIds:(const std::vector<uint32_t>&)displayIds
                 outputPath:(NSString*)outPath
                 excludePid:(pid_t)excludePid
          captureSystemAudio:(BOOL)captureSysAudio
                 captureMic:(BOOL)captureMic
                   micLabel:(NSString*)micLabel
                micDeviceId:(NSString*)micDeviceId
                        fps:(int)fps
                    bitrate:(int)bitrate
                 completion:(void (^)(NSString* errorMessage))completion {
  _isMultiScreen = displayIds.size() > 1;
  _wantsSystemAudio = captureSysAudio;
  _fps = std::clamp(fps, 10, 60);
  std::vector<uint32_t> requestedIds = displayIds;

  [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                             onScreenWindowsOnly:NO
                                               completionHandler:^(SCShareableContent* content, NSError* error) {
    if (error || !content) {
      NSString* msg = error ? error.localizedDescription : @"Screen recording permission is required.";
      completion(msg);
      return;
    }

    NSMutableArray<SCDisplay*>* selectedDisplays = [NSMutableArray array];
    for (uint32_t targetId : requestedIds) {
      for (SCDisplay* d in content.displays) {
        if (d.displayID == targetId) {
          [selectedDisplays addObject:d];
          break;
        }
      }
    }
    if (selectedDisplays.count != requestedIds.size()) {
      completion(@"Selected display is no longer available.");
      return;
    }

    // Exclude our own app's windows (picker/monitor) so the controls never appear in the recording.
    NSMutableArray<SCRunningApplication*>* excludedApps = [NSMutableArray array];
    if (excludePid > 0) {
      for (SCRunningApplication* app in content.applications) {
        if (app.processID == excludePid) {
          [excludedApps addObject:app];
          break;
        }
      }
    }

    if (excludePid > 0 && !excludedApps.count) {
      completion(@"Could not exclude recording controls.");
      return;
    }

    // Compute exact even output pixel dimensions (native Retina up to 3840x2160 for single display).
    int outW = 1920;
    int outH = 1080;
    if (!self->_isMultiScreen) {
      SCDisplay* d = selectedDisplays[0];
      CGDisplayModeRef mode = CGDisplayCopyDisplayMode(d.displayID);
      size_t pw = mode ? CGDisplayModeGetPixelWidth(mode) : static_cast<size_t>(d.width);
      size_t ph = mode ? CGDisplayModeGetPixelHeight(mode) : static_cast<size_t>(d.height);
      if (mode) CGDisplayModeRelease(mode);
      double scale = std::min(1.0, std::min(3840.0 / std::max<size_t>(1, pw), 2160.0 / std::max<size_t>(1, ph)));
      outW = std::max(2, static_cast<int>(pw * scale) & ~1);
      outH = std::max(2, static_cast<int>(ph * scale) & ~1);
    } else {
      int count = static_cast<int>(selectedDisplays.count);
      self->_cols = static_cast<int>(std::ceil(std::sqrt(count)));
      self->_rows = static_cast<int>(std::ceil(static_cast<double>(count) / self->_cols));
      int maxCellW = (count == 2) ? 1920 : 1280;
      int maxCellH = (count == 2) ? 1080 : 720;
      self->_cellWidth = std::min(3840 / self->_cols, maxCellW) & ~1;
      self->_cellHeight = std::min(2160 / self->_rows, maxCellH) & ~1;
      self->_canvasWidth = self->_cols * self->_cellWidth;
      self->_canvasHeight = self->_rows * self->_cellHeight;
      outW = self->_canvasWidth;
      outH = self->_canvasHeight;
      self->_latestBuffers.assign(selectedDisplays.count, nullptr);
    }

    NSError* writerError = nil;
    NSURL* fileUrl = [NSURL fileURLWithPath:outPath];
    self.writer = [AVAssetWriter assetWriterWithURL:fileUrl fileType:AVFileTypeMPEG4 error:&writerError];
    if (writerError || !self.writer) {
      completion(writerError ? writerError.localizedDescription : @"Could not create MP4 writer.");
      return;
    }
    // Periodic movie fragments leave completed portions readable after an interruption.
    self.writer.movieFragmentInterval = CMTimeMake(2, 1);

    NSDictionary* compressionProps = @{
      AVVideoAverageBitRateKey: @(std::max(1500000, bitrate)),
      AVVideoExpectedSourceFrameRateKey: @(self->_fps),
      AVVideoMaxKeyFrameIntervalKey: @(self->_fps * 2),
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      AVVideoAllowFrameReorderingKey: @NO
    };
    NSDictionary* videoSettings = @{
      AVVideoCodecKey: AVVideoCodecTypeH264,
      AVVideoEncoderSpecificationKey: @{(id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES},
      AVVideoWidthKey: @(outW),
      AVVideoHeightKey: @(outH),
      AVVideoCompressionPropertiesKey: compressionProps
    };
    self.videoInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:videoSettings];
    self.videoInput.expectsMediaDataInRealTime = YES;
    if (![self.writer canAddInput:self.videoInput]) {
      completion(@"VideoToolbox H.264 encoder input could not be attached.");
      return;
    }
    [self.writer addInput:self.videoInput];

    NSDictionary* attrs = self->_isMultiScreen ? @{
      (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
      (id)kCVPixelBufferWidthKey: @(outW), (id)kCVPixelBufferHeightKey: @(outH),
      (id)kCVPixelBufferIOSurfacePropertiesKey: @{}
    } : nil;
    self.pixelAdaptor = [AVAssetWriterInputPixelBufferAdaptor
        assetWriterInputPixelBufferAdaptorWithAssetWriterInput:self.videoInput sourcePixelBufferAttributes:attrs];

    if (captureSysAudio || captureMic) {
      NSDictionary* audioSettings = @{
        AVFormatIDKey: @(kAudioFormatMPEG4AAC),
        AVSampleRateKey: @(48000),
        AVNumberOfChannelsKey: @(2),
        AVEncoderBitRateKey: @(128000)
      };
      self.audioInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio outputSettings:audioSettings];
      self.audioInput.expectsMediaDataInRealTime = YES;
      if (![self.writer canAddInput:self.audioInput]) {
        completion(@"Could not attach AAC audio to the video.");
        return;
      }
      [self.writer addInput:self.audioInput];
    }

    if (![self.writer startWriting]) {
      completion(self.writer.error ? self.writer.error.localizedDescription : @"Failed to start MP4 writer.");
      return;
    }

    // Prepare every output before starting any stream. All sample callbacks, the compositor
    // and the AAC writer run on the same serial queue, including the final flush.
    for (NSUInteger i = 0; i < selectedDisplays.count; ++i) {
      SCDisplay* d = selectedDisplays[i];
      SCContentFilter* filter = [[SCContentFilter alloc] initWithDisplay:d
          excludingApplications:excludedApps exceptingWindows:@[]];
      SCStreamConfiguration* cfg = [[SCStreamConfiguration alloc] init];
      cfg.width = self->_isMultiScreen ? self->_cellWidth : outW;
      cfg.height = self->_isMultiScreen ? self->_cellHeight : outH;
      cfg.minimumFrameInterval = CMTimeMake(1, self->_fps);
      cfg.queueDepth = 4;
      cfg.showsCursor = YES;
      cfg.pixelFormat = self->_isMultiScreen ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
      if (i == 0 && captureSysAudio) {
        cfg.capturesAudio = YES;
        cfg.sampleRate = kRate;
        cfg.channelCount = 2;
        cfg.excludesCurrentProcessAudio = YES;
      }

      SCStream* stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:self];
      NSError* addErr = nil;
      if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:self.videoQueue error:&addErr] ||
          (cfg.capturesAudio && ![stream addStreamOutput:self type:SCStreamOutputTypeAudio
              sampleHandlerQueue:self.videoQueue error:&addErr])) {
        [self.writer cancelWriting];
        completion(addErr.localizedDescription ?: @"Could not attach the selected screen or audio.");
        return;
      }
      [self.streams addObject:stream];
    }

    if (captureMic && ![self openMicrophone:micDeviceId label:micLabel]) {
      [self.writer cancelWriting];
      completion(@"Could not open the selected microphone.");
      return;
    }
    self->_running.store(true);
    dispatch_group_t group = dispatch_group_create();
    for (SCStream* stream in self.streams) {
      dispatch_group_enter(group);
      [stream startCaptureWithCompletionHandler:^(NSError* startErr) {
        if (startErr) self.lastError = startErr.localizedDescription;
        dispatch_group_leave(group);
      }];
    }

    dispatch_group_notify(group, self.videoQueue, ^{
      if (self.lastError) {
        [self stopWithDiscard:YES completion:^(NSString*) { completion(self.lastError); }];
        return;
      }
      __weak DictatorNativeRecorder* weak = self;
      if (self->_isMultiScreen) {
        self.compositeTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self.videoQueue);
        uint64_t interval = NSEC_PER_SEC / self->_fps;
        dispatch_source_set_timer(self.compositeTimer, DISPATCH_TIME_NOW, interval, interval / 8);
        dispatch_source_set_event_handler(self.compositeTimer, ^{
          DictatorNativeRecorder* owner = weak;
          if (owner && owner->_multiDirty && owner->_running.load() && !owner->_clock.paused()) {
            [owner compositeMultiScreenAtTime:owner->_clock.movieTime(CMClockGetTime(CMClockGetHostTimeClock()))];
          }
        });
        dispatch_resume(self.compositeTimer);
      }
      if (self.audioInput) {
        self.audioMixTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self.videoQueue);
        dispatch_source_set_timer(self.audioMixTimer, DISPATCH_TIME_NOW, 20 * NSEC_PER_MSEC, 2 * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(self.audioMixTimer, ^{
          DictatorNativeRecorder* owner = weak;
          if (!owner || !owner->_running.load()) return;
          CMTime now = CMClockGetTime(CMClockGetHostTimeClock());
          [owner mixUntil:owner->_clock.movieTime(CMTimeSubtract(now, CMTimeMake(1, 10)))];
          if (owner.micSession && !owner.micSession.running) owner.lastError = @"The microphone disconnected.";
        });
        dispatch_resume(self.audioMixTimer);
      }

      // Report permission or device failures even if the controls have been hidden.
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), self.videoQueue, ^{
        DictatorNativeRecorder* owner = weak;
        if (!owner || !owner->_running.load() || owner.lastError || owner->_clock.paused()) return;
        if (!CMTIME_IS_VALID(owner->_lastVideoPts)) owner.lastError = @"The selected screens did not start.";
        else if (captureMic && !owner->_mic.received) owner.lastError = @"No microphone input. Check microphone access.";
      });
      completion(nil);
    });
  }];
}

// Handles ScreenCaptureKit video and system audio callbacks directly off the main thread.
- (void)stream:(SCStream*)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type {
  if (!_running.load() || !CMSampleBufferIsValid(sampleBuffer)) return;

  if (type == SCStreamOutputTypeAudio) {
    if (!_system.push(sampleBuffer, CMSampleBufferGetPresentationTimeStamp(sampleBuffer), _clock)) {
      self.lastError = @"Unsupported system audio format.";
    }
    return;
  }

  if (type != SCStreamOutputTypeScreen) return;
  CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
  if (_clock.paused() || !CMTIME_IS_NUMERIC(pts) || CMTimeCompare(pts, _clock.resumedAt) < 0) return;

  // Ignore ScreenCaptureKit idle/blank status frames that contain no new image buffer.
  CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
  if (attachments && CFArrayGetCount(attachments) > 0) {
    CFDictionaryRef dict = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(attachments, 0));
    CFNumberRef statusNum = static_cast<CFNumberRef>(
        CFDictionaryGetValue(dict, (__bridge const void*)SCStreamFrameInfoStatus));
    if (statusNum) {
      NSInteger statusVal = 0;
      CFNumberGetValue(statusNum, kCFNumberNSIntegerType, &statusVal);
      if (statusVal != SCFrameStatusComplete) return;
    }
  }

  CVImageBufferRef imgBuf = CMSampleBufferGetImageBuffer(sampleBuffer);
  if (!imgBuf) return;

  if (_isMultiScreen) {
    NSUInteger idx = [self.streams indexOfObject:stream];
    if (idx >= _latestBuffers.size()) return;
    if (_latestBuffers[idx]) CVPixelBufferRelease(_latestBuffers[idx]);
    _latestBuffers[idx] = CVPixelBufferRetain(imgBuf);
    _multiDirty = YES;
  } else {
    [self appendFrame:imgBuf atTime:_clock.movieTime(pts)];
  }
}

- (void)stream:(SCStream*)stream didStopWithError:(NSError*)error {
  if (_running.load() && error) {
    self.lastError = error.localizedDescription;
  }
}

// Handles AVCaptureSession microphone audio buffers.
- (void)captureOutput:(AVCaptureOutput*)output
didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
       fromConnection:(AVCaptureConnection*)connection {
  if (!_running.load() || !CMSampleBufferIsValid(sampleBuffer)) return;
  CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
  CMClockRef clock = self.micSession.synchronizationClock;
  if (clock) pts = CMSyncConvertTime(pts, clock, CMClockGetHostTimeClock());
  if (!_mic.push(sampleBuffer, pts, _clock)) self.lastError = @"Unsupported microphone format.";
}

// A silent desktop may start playing audio later. Check for missing buffers only at Stop.
- (BOOL)missingSystemAudio {
  return _wantsSystemAudio && !_system.received;
}

// Freeze the boundary at Stop before the asynchronous stream shutdown begins.
- (void)stopWithDiscard:(BOOL)discard completion:(void (^)(NSString* errorMessage))completion {
  dispatch_async(self.videoQueue, ^{
    CMTime now = self->_clock.movieTime(CMClockGetTime(CMClockGetHostTimeClock()));
    if (self->_multiDirty && !discard) [self compositeMultiScreenAtTime:now];
    self->_running.store(false);
    // Account for any frame just drained from the queue, including a final composite.
    CMTime end = CMTIME_IS_VALID(self->_lastVideoPts)
        ? CMTimeMaximum(now, CMTimeAdd(self->_lastVideoPts, CMTimeMake(1, self->_fps))) : now;
    if (self.compositeTimer) dispatch_source_cancel(self.compositeTimer);
    if (self.audioMixTimer) dispatch_source_cancel(self.audioMixTimer);
    [self.micSession stopRunning];
    self.micSession = nil;
    dispatch_group_t group = dispatch_group_create();
    for (SCStream* stream in self.streams) {
      dispatch_group_enter(group);
      [stream stopCaptureWithCompletionHandler:^(NSError*) { dispatch_group_leave(group); }];
    }

    dispatch_group_notify(group, self.videoQueue, ^{
      [self.streams removeAllObjects];
      if (discard || !CMTIME_IS_VALID(self->_lastVideoPts) || self.writer.status != AVAssetWriterStatusWriting) {
        NSString* error = self.writer.error.localizedDescription ?: @"No video frames were captured.";
        [self.writer cancelWriting];
        completion(discard ? nil : error);
        return;
      }

      // ScreenCaptureKit sends no new pixels for a static desktop. Hold its last frame
      // through Stop so the movie (including a muted one) has the full duration.
      CMTime last = CMTimeSubtract(end, CMTimeMake(1, self->_fps));
      if (CMTimeCompare(last, self->_lastVideoPts) > 0) {
        [self appendFrame:self->_latestPreviewBuffer atTime:last];
      }
      [self mixUntil:end];
      [self.writer endSessionAtSourceTime:end];
      [self.videoInput markAsFinished];
      [self.audioInput markAsFinished];
      [self.writer finishWritingWithCompletionHandler:^{
        NSString* err = self.writer.status == AVAssetWriterStatusCompleted
            ? nil : (self.writer.error.localizedDescription ?: @"Failed to finalize MP4 file.");
        completion(err);
      }];
    });
  });
}
@end

// ---------- N-API Bindings ----------

namespace {

DictatorNativeRecorder* gRecorder = nil;

napi_value MakeString(napi_env env, const std::string& s) {
  napi_value val = nullptr;
  napi_create_string_utf8(env, s.c_str(), s.size(), &val);
  return val;
}

std::string GetStringProp(napi_env env, napi_value obj, const char* key) {
  napi_value v = nullptr;
  if (napi_get_named_property(env, obj, key, &v) != napi_ok) return "";
  napi_valuetype t = napi_undefined;
  if (napi_typeof(env, v, &t) != napi_ok || t != napi_string) return "";
  size_t len = 0;
  napi_get_value_string_utf8(env, v, nullptr, 0, &len);
  std::string out(len, '\0');
  napi_get_value_string_utf8(env, v, out.data(), len + 1, &len);
  return out;
}

bool GetBoolProp(napi_env env, napi_value obj, const char* key, bool fallback = false) {
  napi_value v = nullptr;
  if (napi_get_named_property(env, obj, key, &v) != napi_ok) return fallback;
  napi_valuetype t = napi_undefined;
  if (napi_typeof(env, v, &t) != napi_ok || t != napi_boolean) return fallback;
  bool b = fallback;
  napi_get_value_bool(env, v, &b);
  return b;
}

int32_t GetIntProp(napi_env env, napi_value obj, const char* key, int32_t fallback = 0) {
  napi_value v = nullptr;
  if (napi_get_named_property(env, obj, key, &v) != napi_ok) return fallback;
  napi_valuetype t = napi_undefined;
  if (napi_typeof(env, v, &t) != napi_ok || t != napi_number) return fallback;
  int32_t n = fallback;
  napi_get_value_int32(env, v, &n);
  return n;
}

// Remember the original target without collecting application names.
napi_value GetFrontmostPid(napi_env env, napi_callback_info) {
  @autoreleasepool {
    napi_value pid = nullptr;
    napi_create_int32(env, [NSWorkspace sharedWorkspace].frontmostApplication.processIdentifier, &pid);
    return pid;
  }
}

// Returns { x, y, width, height } of the frontmost app's first visible window.
napi_value GetFocusedWindowBounds(napi_env env, napi_callback_info) {
  @autoreleasepool {
    NSRunningApplication* app = [NSWorkspace sharedWorkspace].frontmostApplication;
    napi_value nul = nullptr;
    napi_get_null(env, &nul);
    if (!app) return nul;

    pid_t pid = app.processIdentifier;
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
                                                 kCGNullWindowID);
    if (!list) return nul;

    NSArray* windows = (__bridge_transfer NSArray*)list;
    for (NSDictionary* w in windows) {
      if ([w[(id)kCGWindowOwnerPID] intValue] != pid) continue;
      if ([w[(id)kCGWindowLayer] intValue] != 0) continue;
      if ([w[(id)kCGWindowAlpha] doubleValue] <= 0.0) continue;
      NSDictionary* b = w[(id)kCGWindowBounds];
      double width = [b[@"Width"] doubleValue];
      double height = [b[@"Height"] doubleValue];
      if (width <= 1.0 || height <= 1.0) continue;

      napi_value obj = nullptr;
      napi_create_object(env, &obj);
      napi_value xV, yV, wV, hV;
      napi_create_double(env, std::round([b[@"X"] doubleValue]), &xV);
      napi_create_double(env, std::round([b[@"Y"] doubleValue]), &yV);
      napi_create_double(env, std::round(width), &wV);
      napi_create_double(env, std::round(height), &hV);
      napi_set_named_property(env, obj, "x", xV);
      napi_set_named_property(env, obj, "y", yV);
      napi_set_named_property(env, obj, "width", wV);
      napi_set_named_property(env, obj, "height", hV);
      return obj;
    }
    return nul;
  }
}

// Return to the app that started recording before posting the standard Mac paste shortcut.
struct PasteWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  int32_t pid = 0;
  NSInteger revision = 0;
  bool ok = false;
  std::string error;
};

void PasteExecute(napi_env, void* data) {
  auto* job = static_cast<PasteWork*>(data);
  @autoreleasepool {
    NSRunningApplication* target = job->pid > 0
      ? [NSRunningApplication runningApplicationWithProcessIdentifier:job->pid]
      : nil;
    if (target && !target.active) {
      [target activateWithOptions:0];
      for (int i = 0; i < 15 && !target.active; ++i) usleep(10000);
    }
    if (!target || target.terminated || !target.active) {
      job->error = "The original application is no longer available.";
      return;
    }
    constexpr CGKeyCode kKeyV = 9;
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    CGEventRef down = CGEventCreateKeyboardEvent(src, kKeyV, true);
    CGEventRef up = CGEventCreateKeyboardEvent(src, kKeyV, false);
    if (!down || !up) {
      if (down) CFRelease(down);
      if (up) CFRelease(up);
      if (src) CFRelease(src);
      job->error = "Could not create CGEvent keyboard paste event.";
      return;
    }
    CGEventSetFlags(down, kCGEventFlagMaskCommand);
    CGEventSetFlags(up, kCGEventFlagMaskCommand);
    if ([NSWorkspace sharedWorkspace].frontmostApplication.processIdentifier == job->pid &&
        [NSPasteboard generalPasteboard].changeCount == job->revision) {
      CGEventPost(kCGHIDEventTap, down);
      usleep(8000);
      CGEventPost(kCGHIDEventTap, up);
      job->ok = true;
    } else {
      job->error = "The foreground app or clipboard changed.";
    }
    CFRelease(down);
    CFRelease(up);
    if (src) CFRelease(src);
  }
}

void PasteComplete(napi_env env, napi_status, void* data) {
  auto* job = static_cast<PasteWork*>(data);
  if (job->ok) {
    napi_value t = nullptr;
    napi_get_boolean(env, true, &t);
    napi_resolve_deferred(env, job->deferred, t);
  } else {
    napi_value err = nullptr;
    napi_create_error(env, nullptr, MakeString(env, job->error), &err);
    napi_reject_deferred(env, job->deferred, err);
  }
  napi_delete_async_work(env, job->work);
  delete job;
}

napi_value PasteToPid(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int32_t pid = 0;
  if (argc >= 1) napi_get_value_int32(env, argv[0], &pid);

  NSPasteboard* board = [NSPasteboard generalPasteboard];
  NSInteger revision = board.changeCount;
  if (argc >= 2) {
    NSString* expected = [NSString stringWithUTF8String:GetStringProp(env, argv[1], "file").c_str()];
    NSString* actual;
    if (GetBoolProp(env, argv[1], "copyPath")) {
      actual = [board stringForType:NSPasteboardTypeString];
    } else {
      NSArray<NSURL*>* urls = [board readObjectsForClasses:@[NSURL.class]
          options:@{NSPasteboardURLReadingFileURLsOnlyKey:@YES}];
      actual = urls.count == 1 ? urls.firstObject.path : nil;
    }
    if (!actual || [actual compare:expected] != NSOrderedSame) {
      napi_throw_error(env, nullptr, "The recording is no longer on the clipboard.");
      return nullptr;
    }
  }
  auto* job = new PasteWork();
  job->pid = pid;
  job->revision = revision;
  napi_value promise = nullptr;
  napi_create_promise(env, &job->deferred, &promise);
  napi_create_async_work(env, nullptr, MakeString(env, "PasteToPid"), PasteExecute, PasteComplete, job, &job->work);
  napi_queue_async_work(env, job->work);
  return promise;
}

// Starts native ScreenCaptureKit + VideoToolbox recording, resolving a Promise once live.
struct AsyncResult {
  napi_deferred deferred = nullptr;
  napi_threadsafe_function tsfn = nullptr;
  bool ok = false;
  bool stopping = false;
  std::string error;
};

void ResolveAsyncJs(napi_env env, napi_value, void*, void* data) {
  auto* res = static_cast<AsyncResult*>(data);
  bool missingAudio = res->stopping && [gRecorder missingSystemAudio];
  if (res->stopping || !res->ok) gRecorder = nil;
  if (env) {
    if (res->ok) {
      napi_value obj = nullptr;
      napi_create_object(env, &obj);
      napi_value missing = nullptr;
      napi_get_boolean(env, missingAudio, &missing);
      napi_set_named_property(env, obj, "missingSystemAudio", missing);
      napi_resolve_deferred(env, res->deferred, obj);
    } else {
      napi_value err = nullptr;
      napi_create_error(env, nullptr, MakeString(env, res->error), &err);
      napi_reject_deferred(env, res->deferred, err);
    }
  }
  napi_release_threadsafe_function(res->tsfn, napi_tsfn_release);
  delete res;
}

napi_value StartScreenRecording(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  napi_value promise = nullptr;
  napi_deferred deferred = nullptr;
  napi_create_promise(env, &deferred, &promise);

  if (argc < 1) {
    napi_value err = nullptr;
    napi_create_error(env, nullptr, MakeString(env, "startScreenRecording requires an options object."), &err);
    napi_reject_deferred(env, deferred, err);
    return promise;
  }

  napi_value opts = argv[0];
  std::vector<uint32_t> displayIds;
  napi_value idsVal = nullptr;
  if (napi_get_named_property(env, opts, "displayIds", &idsVal) == napi_ok) {
    uint32_t len = 0;
    if (napi_get_array_length(env, idsVal, &len) == napi_ok) {
      for (uint32_t i = 0; i < len; ++i) {
        napi_value elem = nullptr;
        if (napi_get_element(env, idsVal, i, &elem) == napi_ok) {
          uint32_t did = 0;
          if (napi_get_value_uint32(env, elem, &did) == napi_ok && did > 0) {
            displayIds.push_back(did);
          }
        }
      }
    }
  }

  std::string outputPath = GetStringProp(env, opts, "outputPath");
  int32_t excludePid = GetIntProp(env, opts, "excludePid", 0);
  bool captureSysAudio = GetBoolProp(env, opts, "captureSystemAudio", false);
  bool captureMic = GetBoolProp(env, opts, "captureMic", false);
  std::string micLabel = GetStringProp(env, opts, "micLabel");
  std::string micDeviceId = GetStringProp(env, opts, "micDeviceId");
  int32_t fps = GetIntProp(env, opts, "fps", 30);
  int32_t bitrate = GetIntProp(env, opts, "bitrate", 6000000);

  if (displayIds.empty() || outputPath.empty()) {
    napi_value err = nullptr;
    napi_create_error(env, nullptr, MakeString(env, "displayIds and outputPath are required."), &err);
    napi_reject_deferred(env, deferred, err);
    return promise;
  }

  if (gRecorder) {
    napi_value err = nullptr;
    napi_create_error(env, nullptr, MakeString(env, "A screen recording is already active."), &err);
    napi_reject_deferred(env, deferred, err);
    return promise;
  }
  gRecorder = [[DictatorNativeRecorder alloc] init];

  auto* res = new AsyncResult();
  res->deferred = deferred;
  napi_create_threadsafe_function(env, nullptr, nullptr, MakeString(env, "StartScreenRecording"),
                                  0, 1, nullptr, nullptr, nullptr, ResolveAsyncJs, &res->tsfn);

  [gRecorder startWithDisplayIds:displayIds
                      outputPath:[NSString stringWithUTF8String:outputPath.c_str()]
                      excludePid:excludePid
               captureSystemAudio:captureSysAudio
                      captureMic:captureMic
                        micLabel:[NSString stringWithUTF8String:micLabel.c_str()]
                     micDeviceId:[NSString stringWithUTF8String:micDeviceId.c_str()]
                             fps:fps
                         bitrate:bitrate
                      completion:^(NSString* errMsg) {
    res->ok = (errMsg == nil);
    res->error = errMsg ? std::string([errMsg UTF8String]) : "";
    napi_call_threadsafe_function(res->tsfn, res, napi_tsfn_blocking);
  }];

  return promise;
}

napi_value StopScreenRecording(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool discard = false;
  if (argc >= 1) napi_get_value_bool(env, argv[0], &discard);

  napi_value promise = nullptr;
  napi_deferred deferred = nullptr;
  napi_create_promise(env, &deferred, &promise);

  if (!gRecorder) {
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    napi_resolve_deferred(env, deferred, obj);
    return promise;
  }

  auto* res = new AsyncResult();
  res->deferred = deferred;
  napi_create_threadsafe_function(env, nullptr, nullptr, MakeString(env, "StopScreenRecording"),
                                  0, 1, nullptr, nullptr, nullptr, ResolveAsyncJs, &res->tsfn);

  res->stopping = true;
  [gRecorder stopWithDiscard:discard completion:^(NSString* errMsg) {
    res->ok = (errMsg == nil);
    res->error = errMsg ? std::string([errMsg UTF8String]) : "";
    napi_call_threadsafe_function(res->tsfn, res, napi_tsfn_blocking);
  }];

  return promise;
}

// Pause this running writer in place so Resume continues the same MP4.
napi_value SetRecordingPaused(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value value;
  napi_get_cb_info(env, info, &argc, &value, nullptr, nullptr);
  bool paused;
  if (argc && napi_get_value_bool(env, value, &paused) == napi_ok) [gRecorder setRecordingPaused:paused];
  return nullptr;
}

napi_value SetRecordingGains(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double mic = 1.0, sys = 1.0;
  if (argc >= 1) napi_get_value_double(env, argv[0], &mic);
  if (argc >= 2) napi_get_value_double(env, argv[1], &sys);
  if (gRecorder) {
    [gRecorder setMicGain:static_cast<float>(mic) systemGain:static_cast<float>(sys)];
  }
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

napi_value GetRecordingStatus(napi_env env, napi_callback_info) {
  napi_value obj = nullptr;
  napi_create_object(env, &obj);
  bool running = false;
  float micLevel = 0.0f, sysLevel = 0.0f;
  std::string err;
  if (gRecorder) {
    [gRecorder getStatusRunning:&running micLevel:&micLevel systemLevel:&sysLevel error:&err];
  }
  napi_value rV, mV, sV;
  napi_get_boolean(env, running, &rV);
  napi_create_double(env, micLevel, &mV);
  napi_create_double(env, sysLevel, &sV);
  napi_set_named_property(env, obj, "running", rV);
  napi_set_named_property(env, obj, "micLevel", mV);
  napi_set_named_property(env, obj, "systemLevel", sV);
  napi_set_named_property(env, obj, "error", MakeString(env, err));
  return obj;
}

napi_value GetPreviewJpeg(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int32_t maxWidth = 360;
  double quality = 0.65;
  if (argc >= 1) napi_get_value_int32(env, argv[0], &maxWidth);
  if (argc >= 2) napi_get_value_double(env, argv[1], &quality);

  napi_value nul = nullptr;
  napi_get_null(env, &nul);
  if (!gRecorder) return nul;

  NSData* data = [gRecorder copyPreviewJpegWithMaxWidth:maxWidth quality:static_cast<float>(quality)];
  if (!data || data.length == 0) return nul;

  napi_value buf = nullptr;
  void* dst = nullptr;
  if (napi_create_buffer_copy(env, data.length, data.bytes, &dst, &buf) != napi_ok) return nul;
  return buf;
}

napi_value Init(napi_env env, napi_value exports) {
  const napi_property_descriptor props[] = {
      {"getFrontmostPid", nullptr, GetFrontmostPid, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getFocusedWindowBounds", nullptr, GetFocusedWindowBounds, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"pasteToPid", nullptr, PasteToPid, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"startScreenRecording", nullptr, StartScreenRecording, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stopScreenRecording", nullptr, StopScreenRecording, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setRecordingPaused", nullptr, SetRecordingPaused, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setRecordingGains", nullptr, SetRecordingGains, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getRecordingStatus", nullptr, GetRecordingStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getPreviewJpeg", nullptr, GetPreviewJpeg, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
