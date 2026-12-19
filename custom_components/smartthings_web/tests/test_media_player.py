"""Regression tests for SmartThings speaker feature discovery."""

from __future__ import annotations

import asyncio
from enum import IntFlag
from pathlib import Path
import sys
from types import ModuleType
import unittest


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
package = sys.modules.setdefault("smartthings_web", ModuleType("smartthings_web"))
package.__path__ = [str(PACKAGE_ROOT)]  # type: ignore[attr-defined]
package.SmartThingsWebConfigEntry = object  # type: ignore[attr-defined]

sys.modules.setdefault("homeassistant", ModuleType("homeassistant"))
sys.modules.setdefault("homeassistant.components", ModuleType("homeassistant.components"))
media_module = ModuleType("homeassistant.components.media_player")


class MediaPlayerEntity:
    """Minimal HA media-player entity stub."""


class MediaPlayerEntityFeature(IntFlag):
    """Minimal distinct feature flags used by the integration."""

    TURN_ON = 1
    TURN_OFF = 2
    PLAY = 4
    PAUSE = 8
    STOP = 16
    NEXT_TRACK = 32
    PREVIOUS_TRACK = 64
    VOLUME_SET = 128
    VOLUME_MUTE = 256
    PLAY_MEDIA = 512
    REPEAT_SET = 1024
    SHUFFLE_SET = 2048
    SELECT_SOURCE = 4096


media_module.MediaPlayerEntity = MediaPlayerEntity  # type: ignore[attr-defined]
media_module.MediaPlayerEntityFeature = MediaPlayerEntityFeature  # type: ignore[attr-defined]
sys.modules["homeassistant.components.media_player"] = media_module

const_module = ModuleType("homeassistant.const")
const_module.STATE_IDLE = "idle"  # type: ignore[attr-defined]
const_module.STATE_OFF = "off"  # type: ignore[attr-defined]
const_module.STATE_PAUSED = "paused"  # type: ignore[attr-defined]
const_module.STATE_PLAYING = "playing"  # type: ignore[attr-defined]
sys.modules["homeassistant.const"] = const_module

core_module = ModuleType("homeassistant.core")
core_module.HomeAssistant = object  # type: ignore[attr-defined]
sys.modules["homeassistant.core"] = core_module

exceptions_module = ModuleType("homeassistant.exceptions")
exceptions_module.HomeAssistantError = type("HomeAssistantError", (Exception,), {})
sys.modules["homeassistant.exceptions"] = exceptions_module

sys.modules.setdefault("homeassistant.helpers", ModuleType("homeassistant.helpers"))
entity_platform = ModuleType("homeassistant.helpers.entity_platform")
entity_platform.AddConfigEntryEntitiesCallback = object  # type: ignore[attr-defined]
sys.modules["homeassistant.helpers.entity_platform"] = entity_platform

entity_module = ModuleType("smartthings_web.entity")


class SmartThingsWebDeviceEntity:
    """Minimal integration entity base stub."""

    def __init__(self, _runtime: object, device: object, *_args: object) -> None:
        self.runtime = _runtime
        self.bridge_device = device
        self.device_id = device.device_id  # type: ignore[attr-defined]


entity_module.SmartThingsWebDeviceEntity = SmartThingsWebDeviceEntity  # type: ignore[attr-defined]
entity_module.device_info_for = lambda *_args, **_kwargs: {}  # type: ignore[attr-defined]
sys.modules["smartthings_web.entity"] = entity_module

from smartthings_web.media_player import (  # noqa: E402
    SmartThingsWebMediaPlayer,
    _preferred_command,
)
from smartthings_web.models import BridgeControl, BridgeDevice, BridgeState  # noqa: E402


class SmartThingsWebMediaPlayerTests(unittest.TestCase):
    """Expose the command strings pushed by the live speaker devices."""

    def test_space_delimited_supported_commands_enable_all_speaker_controls(self) -> None:
        values = {
            "switch": "on",
            "playbackStatus": "stopped",
            "supportedPlaybackCommands": "play pause stop",
            "supportedTrackControlCommands": "nextTrack previousTrack",
            "volume": 10,
            "mute": "unmuted",
            "audioTrackData": {
                "title": "Track",
                "artist": "Artist",
                "totalTimeMs": 185000,
                "positionMs": 23000,
            },
            "repeatMode": "repeat all",
            "shuffle": "on",
            "inputSource": "Bluetooth",
            "supportedInputSources": ["Bluetooth", "Wi-Fi"],
        }
        states = [
            BridgeState(
                "main",
                attribute,
                attribute,
                value,
                None,
                "2026-08-25T00:00:00Z",
            )
            for attribute, value in values.items()
        ]
        device = BridgeDevice(
            "dev_001",
            "loc_001",
            None,
            "Living room speaker",
            None,
            True,
            states={state.key: state for state in states},
            controls=_media_controls(),
        )

        player = SmartThingsWebMediaPlayer(object(), device)
        features = player.supported_features

        for feature in (
            MediaPlayerEntityFeature.TURN_ON,
            MediaPlayerEntityFeature.TURN_OFF,
            MediaPlayerEntityFeature.PLAY,
            MediaPlayerEntityFeature.PAUSE,
            MediaPlayerEntityFeature.STOP,
            MediaPlayerEntityFeature.NEXT_TRACK,
            MediaPlayerEntityFeature.PREVIOUS_TRACK,
            MediaPlayerEntityFeature.VOLUME_SET,
            MediaPlayerEntityFeature.VOLUME_MUTE,
            MediaPlayerEntityFeature.PLAY_MEDIA,
            MediaPlayerEntityFeature.REPEAT_SET,
            MediaPlayerEntityFeature.SHUFFLE_SET,
            MediaPlayerEntityFeature.SELECT_SOURCE,
        ):
            with self.subTest(feature=feature):
                self.assertTrue(features & feature)
        self.assertEqual(player.media_title, "Track")
        self.assertEqual(player.media_artist, "Artist")
        self.assertEqual(player.media_duration, 185)
        self.assertEqual(player.media_position, 23)
        self.assertEqual(
            player.media_position_updated_at.isoformat(),
            "2026-08-25T00:00:00+00:00",
        )
        self.assertEqual(player.repeat, "all")
        self.assertTrue(player.shuffle)
        self.assertEqual(player.source, "Bluetooth")
        self.assertEqual(player.source_list, ["Bluetooth", "Wi-Fi"])
        self.assertEqual(
            player.extra_state_attributes["audioTrackData"],
            {
                "title": "Track",
                "artist": "Artist",
                "totalTimeMs": 185000,
                "positionMs": 23000,
            },
        )

    def test_track_data_alone_does_not_invent_a_play_track_control(self) -> None:
        track = BridgeState(
            "main",
            "audioTrackData",
            "audioTrackData",
            {"title": "Track"},
            None,
            "2026-08-25T00:00:00Z",
        )
        device = BridgeDevice(
            "dev_002",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            states={track.key: track},
            controls={},
        )

        features = SmartThingsWebMediaPlayer(object(), device).supported_features

        self.assertFalse(features & MediaPlayerEntityFeature.PLAY_MEDIA)
        self.assertFalse(features & MediaPlayerEntityFeature.REPEAT_SET)
        self.assertFalse(features & MediaPlayerEntityFeature.SHUFFLE_SET)
        self.assertFalse(features & MediaPlayerEntityFeature.SELECT_SOURCE)

    def test_track_command_uses_only_observed_actions(self) -> None:
        primary = BridgeControl(
            "next",
            "button",
            "Next track",
            attribute="audioTrackData",
            commands=("nextTrack",),
        )
        fallback = BridgeControl(
            "playback",
            "enumerated",
            "Playback",
            attribute="playbackStatus",
            options=("fast forwarding",),
            option_commands={"fast forwarding": "fastForward"},
        )
        primary_device = BridgeDevice(
            "dev_primary",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            controls={primary.control_id: primary},
        )
        fallback_device = BridgeDevice(
            "dev_fallback",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            controls={fallback.control_id: fallback},
        )
        ambiguous_primary_device = BridgeDevice(
            "dev_ambiguous",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            controls={
                "next_1": primary,
                "next_2": BridgeControl(
                    "next_2",
                    "button",
                    "Next track 2",
                    attribute="audioTrackData",
                    commands=("nextTrack",),
                ),
                fallback.control_id: fallback,
            },
        )
        unavailable_device = BridgeDevice(
            "dev_none",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
        )

        self.assertEqual(
            _preferred_command(primary_device, "nextTrack", "fastForward"),
            "nextTrack",
        )
        self.assertEqual(
            _preferred_command(fallback_device, "nextTrack", "fastForward"),
            "fastForward",
        )
        self.assertEqual(
            _preferred_command(
                ambiguous_primary_device,
                "nextTrack",
                "fastForward",
            ),
            "fastForward",
        )
        with self.assertRaises(exceptions_module.HomeAssistantError):
            _preferred_command(unavailable_device, "nextTrack", "fastForward")

    def test_second_duration_is_not_misread_as_milliseconds(self) -> None:
        duration = BridgeState(
            "main",
            "mediaPlayback",
            "duration",
            3600,
            "s",
            "2026-08-25T00:00:00Z",
        )
        device = BridgeDevice(
            "dev_seconds",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            states={duration.key: duration},
        )

        self.assertEqual(SmartThingsWebMediaPlayer(object(), device).media_duration, 3600)

    def test_unsafe_control_cannot_advertise_or_supply_media_fallback(self) -> None:
        unsafe = BridgeControl(
            "garageDoorControl",
            "button",
            "Garage door",
            attribute="playbackStatus",
            commands=("fastForward", "playTrackAndResume"),
        )
        device = BridgeDevice(
            "dev_unsafe",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            controls={unsafe.control_id: unsafe},
        )

        features = SmartThingsWebMediaPlayer(object(), device).supported_features

        self.assertFalse(features & MediaPlayerEntityFeature.NEXT_TRACK)
        self.assertFalse(features & MediaPlayerEntityFeature.PLAY_MEDIA)
        with self.assertRaises(exceptions_module.HomeAssistantError):
            _preferred_command(device, "nextTrack", "fastForward")

    def test_speech_control_does_not_advertise_generic_play_media(self) -> None:
        speech = BridgeControl(
            "tts",
            "button",
            "Text to speech",
            component="main",
            capability="speechSynthesis",
            attribute="phrase",
            commands=("playTrackAndResume",),
        )
        device = BridgeDevice(
            "dev_speech",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            controls={speech.control_id: speech},
        )

        features = SmartThingsWebMediaPlayer(object(), device).supported_features

        self.assertFalse(features & MediaPlayerEntityFeature.PLAY_MEDIA)

    def test_tts_media_type_is_rejected_without_observed_tts_argument_shape(self) -> None:
        device = BridgeDevice(
            "dev_tts",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            controls=_media_controls(),
        )

        class Client:
            def __init__(self) -> None:
                self.calls: list[dict[str, object]] = []

            async def async_execute_command(self, **kwargs: object) -> None:
                self.calls.append(kwargs)

        client = Client()
        runtime = type("Runtime", (), {"client": client})()
        player = SmartThingsWebMediaPlayer(runtime, device)

        async def exercise() -> None:
            await player.async_play_media("tts", "hello")

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(exercise())
        self.assertEqual(client.calls, [])

    def test_all_media_services_forward_exact_bridge_commands_without_state_mutation(self) -> None:
        values = {
            "switch": "off",
            "playbackStatus": "stopped",
            "supportedPlaybackCommands": "play pause stop",
            "supportedTrackControlCommands": "nextTrack previousTrack",
            "volume": 10,
            "mute": "unmuted",
            "audioTrackData": {"title": "Before"},
        }
        states = [
            BridgeState(
                "main",
                attribute,
                attribute,
                value,
                None,
                "2026-08-25T00:00:00Z",
            )
            for attribute, value in values.items()
        ]
        device = BridgeDevice(
            "dev_003",
            "loc_001",
            None,
            "Speaker",
            None,
            True,
            states={state.key: state for state in states},
            controls=_media_controls(),
        )

        class Client:
            def __init__(self) -> None:
                self.calls: list[dict[str, object]] = []

            async def async_execute_command(self, **kwargs: object) -> None:
                self.calls.append(kwargs)

        client = Client()
        runtime = type("Runtime", (), {"client": client})()
        player = SmartThingsWebMediaPlayer(runtime, device)
        before = {key: state.value for key, state in device.states.items()}

        async def exercise() -> None:
            await player.async_turn_on()
            await player.async_turn_off()
            await player.async_media_play()
            await player.async_media_pause()
            await player.async_media_stop()
            await player.async_media_next_track()
            await player.async_media_previous_track()
            await player.async_set_volume_level(0.25)
            await player.async_mute_volume(True)
            await player.async_mute_volume(False)
            await player.async_play_media("music", "track-123")
            await player.async_set_repeat("all")
            await player.async_set_shuffle(True)
            await player.async_select_source("Bluetooth")

        asyncio.run(exercise())

        self.assertEqual(
            [call["command"] for call in client.calls],
            [
                "on",
                "off",
                "play",
                "pause",
                "stop",
                "nextTrack",
                "previousTrack",
                "setVolume",
                "mute",
                "unmute",
                "playTrackAndResume",
                "setRepeat",
                "setShuffle",
                "setInputSource",
            ],
        )
        self.assertEqual(client.calls[7]["arguments"], [25])
        self.assertEqual(client.calls[10]["arguments"], ["track-123"])
        self.assertEqual(client.calls[11]["arguments"], ["all"])
        self.assertEqual(client.calls[12]["arguments"], [True])
        self.assertEqual(client.calls[13]["arguments"], ["Bluetooth"])
        self.assertEqual(
            {key: state.value for key, state in device.states.items()},
            before,
        )

    def test_media_position_updated_at_requires_timezone_aware_timestamp(self) -> None:
        def _player(updated_at: str) -> SmartThingsWebMediaPlayer:
            elapsed = BridgeState(
                "main",
                "mediaPlayback",
                "elapsedTime",
                42,
                None,
                updated_at,
            )
            device = BridgeDevice(
                "dev_pos",
                "loc_001",
                None,
                "Speaker",
                None,
                True,
                states={elapsed.key: elapsed},
            )
            return SmartThingsWebMediaPlayer(object(), device)

        # A naive SmartThings timestamp must not surface as a naive datetime, which
        # Home Assistant rejects for media_position_updated_at.
        self.assertIsNone(_player("2026-08-25T00:00:00").media_position_updated_at)
        aware = _player("2026-08-25T00:00:00Z").media_position_updated_at
        self.assertIsNotNone(aware)
        self.assertIsNotNone(aware.tzinfo)
        self.assertEqual(aware.isoformat(), "2026-08-25T00:00:00+00:00")


class SmartThingsWebMediaSourceTests(unittest.TestCase):
    """tts.speak and the media browser hand play_media a media-source:// id."""

    def _player(self):
        device = BridgeDevice("dev_003", "loc_001", None, "Speaker", None, True,
                              states={}, controls=_media_controls())

        class Client:
            def __init__(self) -> None:
                self.calls: list[dict[str, object]] = []

            async def async_execute_command(self, **kwargs: object) -> None:
                self.calls.append(kwargs)

        client = Client()
        runtime = type("Runtime", (), {"client": client})()
        player = SmartThingsWebMediaPlayer(runtime, device)
        player.hass = object()
        player.entity_id = "media_player.speaker"
        return player, client

    def _install_media_source(self, resolve):
        source = ModuleType("homeassistant.components.media_source")
        source.async_resolve_media = resolve  # type: ignore[attr-defined]
        previous = sys.modules.get("homeassistant.components.media_source")
        sys.modules["homeassistant.components.media_source"] = source
        components = sys.modules["homeassistant.components"]
        previous_attr = getattr(components, "media_source", None)
        components.media_source = source  # type: ignore[attr-defined]
        media_module.async_process_play_media_url = (  # type: ignore[attr-defined]
            lambda _hass, url: url if url.startswith("http") else f"http://ha.local:8123{url}"
        )

        def restore() -> None:
            if previous is None:
                sys.modules.pop("homeassistant.components.media_source", None)
            else:
                sys.modules["homeassistant.components.media_source"] = previous
            components.media_source = previous_attr  # type: ignore[attr-defined]

        self.addCleanup(restore)

    def test_tts_media_source_is_resolved_to_a_playable_url(self) -> None:
        calls: list[tuple[object, ...]] = []

        async def resolve(hass, media_id, target):
            calls.append((media_id, target))
            return type("Play", (), {"url": "/api/tts_proxy/abc.mp3", "mime_type": "audio/mpeg"})()

        self._install_media_source(resolve)
        player, client = self._player()

        asyncio.run(player.async_play_media("music", "media-source://tts/cloud?message=hi"))

        self.assertEqual(calls, [("media-source://tts/cloud?message=hi", "media_player.speaker")])
        self.assertEqual([call["command"] for call in client.calls], ["playTrackAndResume"])
        self.assertEqual(client.calls[0]["arguments"], ["http://ha.local:8123/api/tts_proxy/abc.mp3"])

    def test_unresolvable_media_source_is_a_home_assistant_error(self) -> None:
        async def resolve(hass, media_id, target):
            raise ValueError("Unresolvable")

        self._install_media_source(resolve)
        player, client = self._player()

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(player.async_play_media("music", "media-source://media_source/local/x.mp3"))
        self.assertEqual(client.calls, [])


class SmartThingsWebAudioNotificationTests(unittest.TestCase):
    """Home Mini / Chromecast: TTS through the audioNotification catalog command."""

    def _speaker(self, *commands):
        from smartthings_web.models import BridgeCommandArgument, BridgeCommandDescriptor

        def descriptor(name: str, role: str | None = "audionotification", uri_type: str = "string"):
            return BridgeCommandDescriptor(
                "identifier_main", "identifier_audio", 1, name,
                (BridgeCommandArgument("uri", True, False, {"type": uri_type}),
                 BridgeCommandArgument("level", False, False, {"type": "integer", "minimum": 0, "maximum": 100})),
                "advanced", "state", name, "capability", component_role="main", capability_role=role,
            )

        built = tuple(descriptor(*item) if isinstance(item, tuple) else descriptor(item) for item in commands)
        device = BridgeDevice("dev_mini", "loc_001", None, "Galaxy Home Mini", None, True,
                              states={}, controls={}, commands=built)

        class Client:
            def __init__(self) -> None:
                self.calls: list[dict[str, object]] = []

            async def async_execute_command(self, **kwargs: object) -> None:
                self.calls.append(kwargs)

        client = Client()
        player = SmartThingsWebMediaPlayer(type("Runtime", (), {"client": client})(), device)
        return player, client

    def test_play_media_uses_play_track_and_restore_receipt_only(self) -> None:
        player, client = self._speaker("playTrack", "playTrackAndRestore", "playTrackAndResume")

        self.assertTrue(player.supported_features & MediaPlayerEntityFeature.PLAY_MEDIA)
        asyncio.run(player.async_play_media("audio/mpeg", "http://ha.local:8123/api/tts_proxy/a.mp3"))

        self.assertEqual(client.calls, [{
            "target_type": "device",
            "target_id": "dev_mini",
            "component": "identifier_main",
            "capability": "identifier_audio",
            "command": "playTrackAndRestore",
            "arguments": ["http://ha.local:8123/api/tts_proxy/a.mp3"],
            "require_advanced": True,
            "confirm": False,
            "timeout": 30,
        }])

    def test_play_track_is_the_fallback_and_only_urls_are_sent(self) -> None:
        player, client = self._speaker("playTrack")

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(player.async_play_media("music", "not a url"))
        asyncio.run(player.async_play_media("music", "https://example.com/a.mp3"))

        self.assertEqual([call["command"] for call in client.calls], ["playTrack"])

    def test_no_play_media_without_the_audio_notification_role(self) -> None:
        for commands in ((("playTrackAndRestore", None),), (("playTrack", "audionotification", "integer"),), ()):
            with self.subTest(commands=commands):
                player, _client = self._speaker(*commands)
                self.assertFalse(player.supported_features & MediaPlayerEntityFeature.PLAY_MEDIA)


def _media_controls() -> dict[str, BridgeControl]:
    controls = [
        BridgeControl(
            "power",
            "toggle",
            "Power",
            component="main",
            capability="switch",
            attribute="switch",
            commands=("on", "off"),
        ),
        BridgeControl(
            "playback",
            "enumerated",
            "Playback",
            component="main",
            capability="mediaPlayback",
            attribute="playbackStatus",
            options=("playing", "paused", "stopped"),
            option_commands={
                "playing": "play",
                "paused": "pause",
                "stopped": "stop",
            },
        ),
        BridgeControl(
            "next",
            "button",
            "Next track",
            component="main",
            capability="mediaTrackControl",
            attribute="audioTrackData",
            commands=("nextTrack",),
        ),
        BridgeControl(
            "previous",
            "button",
            "Previous track",
            component="main",
            capability="mediaTrackControl",
            attribute="audioTrackData",
            commands=("previousTrack",),
        ),
        BridgeControl(
            "volume",
            "slider",
            "Volume",
            component="main",
            capability="audioVolume",
            attribute="volume",
            minimum=0,
            maximum=100,
            step=1,
        ),
        BridgeControl(
            "mute",
            "toggle",
            "Mute",
            component="main",
            capability="audioMute",
            attribute="mute",
            commands=("mute", "unmute"),
        ),
        BridgeControl(
            "play_track",
            "button",
            "Play track and resume",
            component="main",
            capability="audioTrackData",
            attribute="audioTrackData",
            commands=("playTrackAndResume",),
        ),
        BridgeControl(
            "repeat",
            "enumerated",
            "Repeat",
            component="main",
            capability="mediaPlaybackRepeat",
            attribute="repeatMode",
            options=("off", "one", "all"),
            commands=("setRepeat",),
        ),
        BridgeControl(
            "shuffle",
            "toggle",
            "Shuffle",
            component="main",
            capability="mediaPlaybackShuffle",
            attribute="shuffle",
            commands=("setShuffle",),
        ),
        BridgeControl(
            "source",
            "enumerated",
            "Source",
            component="main",
            capability="mediaInputSource",
            attribute="inputSource",
            options=("Bluetooth", "Wi-Fi"),
            commands=("setInputSource",),
        ),
    ]
    return {control.control_id: control for control in controls}


if __name__ == "__main__":
    unittest.main()
