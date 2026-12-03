import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, Linking, NativeEventEmitter, NativeModules,
  PermissionsAndroid, Platform, Pressable, StyleSheet, Text, UIManager, View,
} from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { LensPreset } from './tryOnEntry';

type SnapSdk = typeof import('@snap/camera-kit-react-native');
type LensOutcome = 'applied' | 'session-missing' | 'no-result' | 'repository-timeout' |
  'repository-error' | 'apply-rejected' | 'apply-error' | 'first-frame-timeout' | 'cancelled';
type LensLookup = {
  applyPublishedLens: (lensId: string, groupId: string) => Promise<LensOutcome>;
  inspectLensGroups?: (customGroupId: string, sampleGroupId: string, lensId: string) => Promise<void>;
  cancel: () => Promise<void>;
};
type Facing = 'front' | 'back';
type Permission = 'checking' | 'granted' | 'denied' | 'blocked';

type Props = {
  active: boolean;
  lens: LensPreset;
  apiToken?: string;
  lensGroupId?: string;
  sampleGroupId?: string;
  onClose: () => void;
};
type CameraCredentials = Required<Pick<Props, 'apiToken' | 'lensGroupId'>> &
  Pick<Props, 'lens' | 'sampleGroupId'> & { lensId: string };

const cameraPermission = PermissionsAndroid.PERMISSIONS.CAMERA;
const authorizationError = 'Camera Kit rejected the app credentials. Verify the Android staging token for ShopX Jewellery.';

// The SDK owns one native session. Serialize native opens and closes across
// focus changes so an old screen cannot release a newer screen's camera.
let sessionQueue: Promise<unknown> = Promise.resolve();

function enqueueSession<T>(work: () => Promise<T>): Promise<T> {
  const operation = sessionQueue.then(work, work);
  sessionQueue = operation.catch(() => undefined);
  return operation;
}

function cameraKitErrorKind(error: unknown) {
  const payload = error as { message?: unknown; cause?: unknown } | null | undefined;
  const details = [payload?.message, payload?.cause].filter(value => typeof value === 'string').join(' ');
  if (/unauthori[sz]ed|not authori[sz]ed|invalid (?:api )?token|\b401\b|\b403\b|forbidden/i.test(details)) {
    return 'authorization';
  }
  if (/minimum sdk|incompatible|unsupported (?:lens|feature|sdk)|requires .*sdk/i.test(details)) return 'unsupported';
  if (/still processing|lens (?:is )?processing/i.test(details)) return 'processing';
  if (/failed to download|download (?:failed|error)|asset download/i.test(details)) return 'download';
  if (/network|connection|socket|\bdns\b|ssl|unknownhost/i.test(details)) return 'network';
  return 'sdk';
}

const SnapPreview = memo(function SnapPreview({ sdk, facing, onLayout }: {
  sdk: SnapSdk; facing: Facing; onLayout: () => void;
}) {
  return <sdk.NativeView
    style={StyleSheet.absoluteFill}
    cameraPosition={facing}
    mirrorFramesHorizontally={facing === 'front'}
    onLayout={onLayout}
  />;
});

function CameraSession({
  sdk, apiToken, lensGroupId, lensId, lens: { title, initialFacing, guidance }, sampleGroupId, onRetry,
}: CameraCredentials & { sdk: SnapSdk; onRetry: () => void }) {
  const { top, bottom } = useSafeAreaInsets();
  const [facing, setFacing] = useState<Facing>(initialFacing);
  const [phase, setPhase] = useState<'starting' | 'loading' | 'ready' | 'error'>('starting');
  const [message, setMessage] = useState('');
  const startLookup = useRef<(() => void) | undefined>();
  const onPreviewLayout = useCallback(() => startLookup.current?.(), []);

  useEffect(() => {
    const native = sdk.CameraKitReactNative;
    const lookup = requireOptionalNativeModule<LensLookup>('ShopXSnapLensLookup');
    let active = true;
    let failed = false;
    let closed = false;
    let opening = false;
    let timeout: ReturnType<typeof setTimeout>;
    async function releaseSession() {
      try {
        await lookup?.cancel();
      } finally {
        await native.closeSession();
      }
    }
    const close = () => {
      if (closed) return;
      closed = true;
      void enqueueSession(releaseSession).catch(() => undefined);
    };
    const fail = (description: string) => {
      if (!active || failed) return;
      failed = true;
      clearTimeout(timeout);
      startLookup.current = undefined;
      setMessage(description);
      setPhase('error');
      close();
    };

    // Use the installed native error event without the SDK logger. Error
    // payloads can contain service details, so they stay out of app logs.
    const events = new NativeEventEmitter(NativeModules.CameraKitEventEmitter);
    const errorMessages = {
      authorization: authorizationError,
      network: 'Camera Kit could not reach Snap. Check your connection and try again.',
      download: `Camera Kit could not download ${title}. Try again.`,
      unsupported: `Camera Kit reported that this build cannot run ${title}.`,
      processing: `Snap is still processing ${title}.`,
      sdk: 'Camera Kit reported an unexpected error. Try again.',
    };
    const subscription = events.addListener('error', (error: unknown) => {
      if (!active || !opening || failed) return;
      const kind = cameraKitErrorKind(error);
      if (__DEV__) console.info('[ShopX Camera Kit] Native session error:', kind);
      fail(errorMessages[kind]);
    });
    timeout = setTimeout(() => fail('Camera Kit did not initialize the camera preview in time.'), 15_000);

    async function applyLens() {
      try {
        if (lookup) {
          if (__DEV__) {
            void lookup.inspectLensGroups?.(lensGroupId, sampleGroupId ?? '', lensId)
              .catch(() => console.info('[ShopX Camera Kit] Group diagnostics could not start.'));
          }
          const outcome = await lookup.applyPublishedLens(lensId, lensGroupId);
          if (!active || failed) return;
          if (outcome !== 'applied') {
            const messages: Record<Exclude<LensOutcome, 'applied'>, string> = {
              'session-missing': 'Camera Kit closed the session before the Lens could load. Try again.',
              'no-result': `Snap returned no matching Lens for ${title}.`,
              'repository-timeout': `Snap did not answer the lookup for ${title} in time.`,
              'repository-error': `Camera Kit could not query Snap for ${title}.`,
              'apply-rejected': `Camera Kit rejected ${title} while applying it.`,
              'apply-error': `Camera Kit reported an error while applying ${title}.`,
              'first-frame-timeout': `Camera Kit found ${title}, but it did not produce a camera frame in time.`,
              cancelled: `Camera Kit stopped loading ${title}. Try again.`,
            };
            fail(messages[outcome] ?? `Camera Kit could not display ${title}.`);
            return;
          }
        } else {
          const lenses = await native.loadLensGroup(lensGroupId);
          if (!active || failed) return;
          const lens = lenses.find(item => item.id.toLowerCase() === lensId.toLowerCase());
          if (!lens) {
            fail('Rebuild ShopX to enable direct Lens lookup, then try again.');
            return;
          }
          const applied = await native.applyLens(lens.id, {});
          if (!active || failed) return;
          if (!applied) {
            fail(`Camera Kit could not apply ${title}.`);
            return;
          }
        }
        clearTimeout(timeout);
        setPhase('ready');
      } catch (error) {
        const kind = cameraKitErrorKind(error);
        if (__DEV__ && active) console.info('[ShopX Camera Kit] Lens request failed:', kind);
        fail(errorMessages[kind]);
      }
    }

    async function open() {
      try {
        const opened = await enqueueSession(async () => {
          if (!active || failed) return false;
          // The wrapper returns success without applying the token if a session already exists.
          await releaseSession();
          if (!active || failed) return false;
          opening = true;
          return native.createNewSession(apiToken);
        });
        if (!active || failed) return;
        if (!opened) {
          fail('Camera Kit could not start a session on this device.');
          return;
        }
        if (__DEV__) console.info('[ShopX Camera Kit] Session started with a configured token.');
        startLookup.current = () => {
          startLookup.current = undefined;
          clearTimeout(timeout);
          timeout = setTimeout(() => fail(`Camera Kit took too long to load ${title}.`), 45_000);
          if (__DEV__) console.info('[ShopX Camera Kit] Preview laid out; starting Lens lookup.');
          void applyLens();
        };
        setPhase('loading');
      } catch (error) {
        const kind = cameraKitErrorKind(error);
        if (__DEV__ && active) console.info('[ShopX Camera Kit] Session initialization failed:', kind);
        fail(kind === 'sdk' ? 'Camera Kit could not initialize a session. Try again.' : errorMessages[kind]);
      }
    }

    void open();
    return () => {
      active = false;
      clearTimeout(timeout);
      startLookup.current = undefined;
      subscription.remove();
      close();
    };
  }, [apiToken, lensGroupId, lensId, sampleGroupId, sdk, title]);

  const previewActive = phase === 'loading' || phase === 'ready';

  return <>
    {previewActive ? <SnapPreview sdk={sdk} facing={facing} onLayout={onPreviewLayout} /> : null}
    {phase === 'error' ? <Notice message={message} action="Retry" onAction={onRetry} />
      : phase !== 'ready' ? <Notice busy message={phase === 'starting' ? 'Starting Camera Kit…' : `Loading ${title}…`} />
      : (
        <View pointerEvents="none" style={[styles.guidance, { bottom: bottom + 18 }]}>
          <Text style={styles.guidanceText}>{guidance}</Text>
        </View>
      )}
    {previewActive ? <Pressable
      accessibilityRole="button"
      accessibilityLabel={facing === 'back' ? 'Switch to front camera' : 'Switch to rear camera'}
      onPress={() => setFacing(current => current === 'back' ? 'front' : 'back')}
      style={[styles.switchCamera, { top: top + 12 }]}
    >
      <Ionicons name="camera-reverse-outline" color="#fff5df" size={24} />
    </Pressable> : null}
  </>;
}

function Notice({ message, busy, action, onAction }: {
  message: string; busy?: boolean; action?: string; onAction?: () => void;
}) {
  return <View style={styles.notice}>
    {busy ? <ActivityIndicator color="#e5bf7e" /> : null}
    <Text accessibilityLiveRegion="polite" style={styles.noticeText}>{message}</Text>
    {action && onAction ? <Pressable accessibilityRole="button" style={styles.action} onPress={onAction}>
      <Text style={styles.actionText}>{action}</Text>
    </Pressable> : null}
  </View>;
}

function CameraAccess(credentials: CameraCredentials) {
  const [permission, setPermission] = useState<Permission>('checking');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    PermissionsAndroid.check(cameraPermission)
      .then(granted => { if (active) setPermission(granted ? 'granted' : 'denied'); })
      .catch(() => { if (active) setPermission('denied'); });
    return () => { active = false; };
  }, []);

  const requestPermission = async () => {
    setPermission('checking');
    try {
      const result = await PermissionsAndroid.request(cameraPermission);
      setPermission(result === PermissionsAndroid.RESULTS.GRANTED ? 'granted'
        : result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ? 'blocked' : 'denied');
    } catch {
      setPermission('denied');
    }
  };

  switch (permission) {
    case 'checking':
      return <Notice busy message="Checking camera access…" />;
    case 'denied':
      return <Notice message={`Allow camera access to use ${credentials.lens.title}.`}
        action="Enable camera" onAction={() => void requestPermission()} />;
    case 'blocked':
      return <Notice message="Enable camera access for ShopX in Android settings."
        action="Open settings" onAction={() => void Linking.openSettings().catch(() => undefined)} />;
    case 'granted': {
      // Loading the package before checking its native components can throw in
      // Expo Go or on platforms that haven't built the wrapper.
      const sdk: SnapSdk = require('@snap/camera-kit-react-native');
      return <CameraSession key={attempt} sdk={sdk} {...credentials}
        onRetry={() => setAttempt(value => value + 1)} />;
    }
  }
}

export default function CameraKitView({ active, apiToken, lensGroupId, lens, sampleGroupId, onClose }: Props) {
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const { top } = useSafeAreaInsets();
  const { lensId, title } = lens;

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);

  const placeholderToken = apiToken && /^(?:your|paste|replace)[-_ ]+[a-z _-]*(?:token|key)(?:[-_ ]+here)?$/i.test(apiToken);
  const configured = apiToken && !placeholderToken && lensGroupId && lensId;
  const installed = Platform.OS === 'android' && NativeModules.CameraKitContext &&
    NativeModules.CameraKitEventEmitter && UIManager.getViewManagerConfig('CameraPreview');

  return <View style={styles.container}>
    {Platform.OS !== 'android' ? <Notice message={`${title} Try On is available on Android.`} />
      : !installed ? <Notice message="Open the ShopX Android development build to use Camera Kit." />
      : !configured ? <Notice message={`${title} Try On needs a valid Camera Kit token and Lens IDs.`} />
      : active && foreground ? <CameraAccess apiToken={apiToken} lensGroupId={lensGroupId} lensId={lensId}
        lens={lens} sampleGroupId={sampleGroupId} />
      : null}
    <View pointerEvents="box-none" style={[styles.header, { top: top + 12 }]}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close Try On" style={styles.close} onPress={onClose}>
        <Ionicons name="close" color="#fff5df" size={24} />
      </Pressable>
      <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>{title}</Text>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#17130f', justifyContent: 'center', alignItems: 'center' },
  header: { position: 'absolute', left: 16, right: 68, flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { color: '#fff5df', fontSize: 17, fontWeight: '700', flexShrink: 1, padding: 10, backgroundColor: '#241a13dd', borderRadius: 18 },
  close: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#241a13dd', alignItems: 'center', justifyContent: 'center' },
  switchCamera: { position: 'absolute', right: 16, width: 44, height: 44, borderRadius: 22, backgroundColor: '#241a13dd', alignItems: 'center', justifyContent: 'center' },
  notice: { margin: 22, maxWidth: 340, padding: 20, borderRadius: 16, alignItems: 'center', gap: 12, backgroundColor: '#2a211b' },
  noticeText: { color: '#fff5df', fontSize: 15, lineHeight: 21, textAlign: 'center' },
  action: { paddingHorizontal: 18, minHeight: 44, borderRadius: 12, justifyContent: 'center', backgroundColor: '#e5bf7e' },
  actionText: { color: '#26190e', fontWeight: '700' },
  guidance: { position: 'absolute', maxWidth: '90%', borderRadius: 16, backgroundColor: '#241a13dd', paddingHorizontal: 14, paddingVertical: 8 },
  guidanceText: { color: '#fff5df', textAlign: 'center' },
});
