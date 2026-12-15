// Home Assistant MQTT discovery payloads. One retained message per entity
// published on connect; HA wires up climate + sensor + select entities.
//
// REHAU ↔ HA mode mapping is documented in README. We send the lossy version
// (off ↔ standby, heat ↔ normal/reduced, auto ↔ program/override) and also
// expose REHAU's native mode as a preset so power users see the truth.

import type { BaseIO, IOSnapshot, Room, SystemState } from "@rehau/types";
import type { Topics } from "./topics.js";

export interface DiscoveryContext {
  /** HA discovery prefix; default `homeassistant`. */
  prefix: string;
  topics: Topics;
  /** Stable id used in unique_id and device.identifiers. */
  deviceId: string;
  /** Human-readable installation name, used in HA `device.name`. */
  installationName: string;
  /** ASCII slug — keeps unique_ids stable across renames-with-same-slug. */
  installationSlug: string;
  fwVersion: string;
  /** When true, publish diagnostic sensors for per-room and outdoor calibration offsets. */
  exposeCalibration: boolean;
}

export interface DiscoveryMessage {
  topic: string;
  payload: unknown;
}

const deviceBlock = (ctx: DiscoveryContext) => ({
  identifiers: [`rehau_${ctx.installationSlug}_${ctx.deviceId}`],
  name: ctx.installationName,
  manufacturer: "REHAU",
  model: "Nea Smart 2.0",
  sw_version: ctx.fwVersion,
});

// JINJA inline mappings — must be one-liners. The active-season word
// (`heat` vs `cool`) is baked in at discovery time from the system's
// current operating mode; the bridge republishes discovery whenever
// the season flips. That way HA's climate card only ever shows the
// option that actually drives the device right now.
//
// `program` / `program_override` also map to the active-season word:
// the climate widget represents "is this room currently calling for
// hot/cold?", and a programmed room IS calling for it. Program vs
// manual is exposed via `preset_modes` (the proper REHAU vocabulary
// lives there: normal / reduced / program / program_override /
// standby), so we don't need a separate `auto` mode that duplicates
// half of what presets already do — and "auto" in HA conventionally
// means "system picks heat-or-cool", which REHAU doesn't support
// per-room anyway.
const roomModeToHaJinja = (active: "heat" | "cool"): string =>
  `{{ {'standby':'off','normal':'${active}','reduced':'${active}','program':'${active}','program_override':'${active}','party':'${active}'}.get(value_json.mode, 'off') }}`;

const haModeToRoomJinja = (): string =>
  // Both `heat` and `cool` map back to `normal` — REHAU picks heating
  // vs cooling from the global operating mode, not per-room. To put a
  // room on its weekly schedule, the user picks `program` from the
  // preset dropdown.
  "{{ {'off':'standby','heat':'normal','cool':'normal'}.get(value, 'normal') }}";

const isSystemCooling = (s: SystemState): boolean =>
  s.operatingMode === "cooling_only" || s.operatingMode === "manual_cooling";

// REHAU exposes 5 fancoil speeds via FV0..FV4 (configured) and a separate
// fanRunning flag (motor actually spinning). We expose the *effective* speed:
// the configured level when running, "Spento" otherwise — that's the value
// the user sees on the REHAU display, in plain Italian.
const FAN_SPEED_STATE_JINJA =
  "{% if value_json.fanRunning %}" +
  "{{ ['Spento','Bassa','Media','Alta','Massima'][value_json.fan|int] }}" +
  "{% else %}Spento{% endif %}";

export const buildRoomClimate = (
  ctx: DiscoveryContext,
  room: Room,
  system: SystemState,
): DiscoveryMessage => {
  const cooling = isSystemCooling(system);
  const haActiveMode: "heat" | "cool" = cooling ? "cool" : "heat";
  return ({
  topic: `${ctx.prefix}/climate/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}/config`,
  payload: {
    name: room.name,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}`,
    availability_topic: ctx.topics.availability,
    current_temperature_topic: ctx.topics.roomState(room.id),
    // Render "None" for the no-defaults nullable fields, so an un-polled room
    // doesn't surface phantom 0°C readings. HA's MQTT climate and sensor treat
    // "None" as "no value" (unknown); any other text, such as 'unknown', is
    // rejected as a non-numeric reading (#80).
    current_temperature_template:
      "{% if value_json.temperature is none %}None{% else %}{{ value_json.temperature }}{% endif %}",
    current_humidity_topic: ctx.topics.roomState(room.id),
    current_humidity_template:
      "{% if value_json.humidity is none %}None{% else %}{{ value_json.humidity }}{% endif %}",
    temperature_state_topic: ctx.topics.roomState(room.id),
    // Whichever season is active populates one slot; the other is null.
    // Pick whichever is non-none. (See poller pollRoomDetail routing.)
    temperature_state_template:
      "{% set sp = value_json.setpointHeating if value_json.setpointHeating is not none else value_json.setpointCooling %}" +
      "{% if sp is none %}None{% else %}{{ sp }}{% endif %}",
    temperature_command_topic: ctx.topics.roomSetpointSet(room.id),
    // Range matches the active season — heating 5–31, cooling 15–35.
    // REHAU's <input id="RSH"> enforces the same bounds on the device
    // side, so we mirror them exactly and HA won't offer values REHAU
    // would reject.
    min_temp: cooling ? 15 : 5,
    max_temp: cooling ? 35 : 31,
    temp_step: 0.5,
    // Heating season → Off/Heat, cooling season → Off/Cool. No `auto`
    // (see roomModeToHaJinja for the rationale — programs live in
    // preset_modes, not as a fake HA mode that doesn't actually mean
    // "pick the season" anyway). Discovery is republished on season
    // flip so the dropdown stays in sync.
    modes: cooling ? ["off", "cool"] : ["off", "heat"],
    mode_state_topic: ctx.topics.roomState(room.id),
    mode_state_template: roomModeToHaJinja(haActiveMode),
    mode_command_topic: ctx.topics.roomModeSet(room.id),
    mode_command_template: haModeToRoomJinja(),
    // "party" is display-only: the bridge's roomMode handler drops it (not in ROOM_MODE).
    preset_modes: ["normal", "reduced", "program", "program_override", "party", "standby"],
    preset_mode_state_topic: ctx.topics.roomState(room.id),
    preset_mode_value_template: "{{ value_json.mode }}",
    preset_mode_command_topic: ctx.topics.roomModeSet(room.id),
    // Fancoil speed and flap are exposed as separate `sensor` entities (see
    // buildRoomFanSpeedSensor / buildRoomFlapSensor). HA doesn't have a
    // read-only mode for climate's fan_mode/swing_mode — declaring them
    // without a command topic leaves the dropdown clickable but does nothing,
    // which is worse UX than putting the value on a plain sensor.
    device: deviceBlock(ctx),
  },
});
};

// Standalone room temperature (#67). The climate entity already carries it
// as current_temperature, but a plain sensor is what history graphs,
// statistics and most dashboard cards want.
export const buildRoomTemperatureSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_temperature/config`,
  payload: {
    name: `${room.name} temperatura`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_temperature`,
    state_topic: ctx.topics.roomState(room.id),
    value_template:
      "{% if value_json.temperature is none %}None{% else %}{{ value_json.temperature }}{% endif %}",
    unit_of_measurement: "°C",
    device_class: "temperature",
    state_class: "measurement",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildRoomHumiditySensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_humidity/config`,
  payload: {
    name: `${room.name} umidità`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_humidity`,
    state_topic: ctx.topics.roomState(room.id),
    value_template:
      "{% if value_json.humidity is none %}None{% else %}{{ value_json.humidity }}{% endif %}",
    unit_of_measurement: "%",
    device_class: "humidity",
    state_class: "measurement",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildRoomRemoteTemperatureSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_remote_temperature/config`,
  payload: {
    name: `${room.name} temperatura sonda remota`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_remote_temperature`,
    state_topic: ctx.topics.roomState(room.id),
    value_template:
      "{% if value_json.remoteTemperature is none %}None{% else %}{{ value_json.remoteTemperature }}{% endif %}",
    unit_of_measurement: "°C",
    device_class: "temperature",
    state_class: "measurement",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildOutdoorSensor = (ctx: DiscoveryContext): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_outdoor/config`,
  payload: {
    name: "Temperatura esterna",
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_outdoor`,
    state_topic: ctx.topics.systemState,
    value_template: "{{ value_json.outdoorTemp }}",
    unit_of_measurement: "°C",
    device_class: "temperature",
    state_class: "measurement",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildOperatingModeSelect = (ctx: DiscoveryContext): DiscoveryMessage => ({
  topic: `${ctx.prefix}/select/rehau_${ctx.installationSlug}_${ctx.deviceId}_operating_mode/config`,
  payload: {
    name: "Modalità operativa",
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_operating_mode`,
    state_topic: ctx.topics.systemState,
    value_template: "{{ value_json.operatingMode }}",
    command_topic: ctx.topics.setOperatingMode,
    options: ["heating_only", "cooling_only", "manual_heating", "manual_cooling"],
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildEnergyLevelSelect = (ctx: DiscoveryContext): DiscoveryMessage => ({
  topic: `${ctx.prefix}/select/rehau_${ctx.installationSlug}_${ctx.deviceId}_energy_level/config`,
  payload: {
    name: "Livello energia",
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_energy_level`,
    state_topic: ctx.topics.systemState,
    value_template: "{{ value_json.energyLevel }}",
    command_topic: ctx.topics.setEnergyLevel,
    options: ["normal", "reduced", "standby", "auto", "vacation"],
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

/** Switch entity for the room light (only rooms with `hasLight === true`). */
export const buildRoomLightSwitch = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/switch/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_light/config`,
  payload: {
    name: `${room.name} luce`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_light`,
    state_topic: ctx.topics.roomState(room.id),
    value_template: "{{ 'ON' if value_json.light else 'OFF' }}",
    command_topic: ctx.topics.roomLightSet(room.id),
    payload_on: "true",
    payload_off: "false",
    state_on: "ON",
    state_off: "OFF",
    icon: "mdi:lightbulb",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

const roomFlagSwitch = (
  ctx: DiscoveryContext,
  room: Room,
  slug: string,
  label: string,
  field: string,
  commandTopic: string,
  icon: string,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/switch/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_${slug}/config`,
  payload: {
    name: `${room.name} · ${label}`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_${slug}`,
    state_topic: ctx.topics.roomState(room.id),
    // A payload without the key renders "None" (HA: unknown) instead of a
    // template warning + phantom OFF (#77).
    value_template: `{% if value_json.${field} is defined %}{{ 'ON' if value_json.${field} else 'OFF' }}{% else %}None{% endif %}`,
    command_topic: commandTopic,
    payload_on: "true",
    payload_off: "false",
    state_on: "ON",
    state_off: "OFF",
    icon,
    entity_category: "config",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildRoomLockSwitch = (ctx: DiscoveryContext, room: Room): DiscoveryMessage =>
  roomFlagSwitch(ctx, room, "lock", "Blocco display", "lock", ctx.topics.roomLockSet(room.id), "mdi:lock");

export const buildRoomAutoStartSwitch = (ctx: DiscoveryContext, room: Room): DiscoveryMessage =>
  roomFlagSwitch(
    ctx,
    room,
    "auto_start",
    "Auto avviamento",
    "autoStart",
    ctx.topics.roomAutoStartSet(room.id),
    "mdi:clock-start",
  );

/**
 * Diagnostic binary_sensor that mirrors REHAU's pink fancoil icon: ON while
 * the fancoil motor is actually spinning, OFF otherwise. The climate's
 * `fan_mode` already reports the active speed, but a discrete on/off signal
 * is more useful for automations ("if any fancoil running, kick the supply
 * pump") and dashboard chips.
 */
export const buildRoomFanRunningSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/binary_sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_fan_running/config`,
  payload: {
    name: `${room.name} · fancoil`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_fan_running`,
    state_topic: ctx.topics.roomState(room.id),
    value_template: "{{ 'ON' if value_json.fanRunning else 'OFF' }}",
    payload_on: "ON",
    payload_off: "OFF",
    device_class: "running",
    entity_category: "diagnostic",
    icon: "mdi:fan",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

/**
 * Effective fan speed in plain Italian: "Spento" when the motor is idle,
 * otherwise "Bassa/Media/Alta/Massima" matching REHAU's FV1..FV4 buttons.
 * Sensor (not climate `fan_mode`) so the value is unambiguously read-only:
 * REHAU's HTTP surface doesn't expose a write for fan speed.
 */
export const buildRoomFanSpeedSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_fan_speed/config`,
  payload: {
    name: `${room.name} · velocità fancoil`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_fan_speed`,
    state_topic: ctx.topics.roomState(room.id),
    value_template: FAN_SPEED_STATE_JINJA,
    entity_category: "diagnostic",
    icon: "mdi:fan-speed-1",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

/**
 * Flap position. Read-only sensor for now — if/when REHAU's flap write path
 * is found, this can be promoted to a `switch` with a command topic.
 */
export const buildRoomFlapSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/binary_sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_flap/config`,
  payload: {
    name: `${room.name} · aletta`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_flap`,
    state_topic: ctx.topics.roomState(room.id),
    value_template: "{{ 'ON' if value_json.flap == 1 else 'OFF' }}",
    payload_on: "ON",
    payload_off: "OFF",
    device_class: "opening",
    entity_category: "diagnostic",
    icon: "mdi:valve",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildRoomWindowDetectionSwitch = (ctx: DiscoveryContext, room: Room): DiscoveryMessage =>
  roomFlagSwitch(
    ctx,
    room,
    "window_detection",
    "Rilev. finestra aperta",
    "windowDetection",
    ctx.topics.roomWindowDetectionSet(room.id),
    "mdi:window-open-variant",
  );

/**
 * Boolean "any alarm active" sensor — drives push notifications and dashboard
 * status badges in HA without forcing automations to parse the JSON array.
 */
export const buildAlarmsBinarySensor = (ctx: DiscoveryContext): DiscoveryMessage => ({
  topic: `${ctx.prefix}/binary_sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_alarms_active/config`,
  payload: {
    name: "Allarmi attivi",
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_alarms_active`,
    state_topic: ctx.topics.alarmsActive,
    payload_on: "true",
    payload_off: "false",
    device_class: "problem",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

/**
 * Diagnostic sensors for the installer-tuned offsets — useful so users can see
 * at a glance whether a probe was trimmed and by how much. Read-only here;
 * writes go through /api/v1/installer/calibration (installer code required).
 */
export const buildRoomTempCalibrationSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_cal_temp/config`,
  payload: {
    name: `${room.name} · offset temperatura`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_cal_temp`,
    state_topic: ctx.topics.roomState(room.id),
    value_template:
      "{% if value_json.calibrationTemp is none %}None{% else %}{{ value_json.calibrationTemp }}{% endif %}",
    unit_of_measurement: "°C",
    device_class: "temperature",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:thermometer-plus",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildRoomHumidityCalibrationSensor = (
  ctx: DiscoveryContext,
  room: Room,
): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_cal_humidity/config`,
  payload: {
    name: `${room.name} · offset umidità`,
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${room.id}_cal_humidity`,
    state_topic: ctx.topics.roomState(room.id),
    value_template:
      "{% if value_json.calibrationHumidity is none %}None{% else %}{{ value_json.calibrationHumidity }}{% endif %}",
    unit_of_measurement: "%",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:water-percent",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildOutdoorOffsetSensor = (ctx: DiscoveryContext): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_outdoor_offset/config`,
  payload: {
    name: "Offset temperatura esterna",
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_outdoor_offset`,
    state_topic: ctx.topics.systemState,
    value_template: "{{ value_json.outdoorOffset }}",
    unit_of_measurement: "°C",
    device_class: "temperature",
    state_class: "measurement",
    entity_category: "diagnostic",
    icon: "mdi:thermometer-plus",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

export const buildAlarmsCountSensor = (ctx: DiscoveryContext): DiscoveryMessage => ({
  topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_alarms_count/config`,
  payload: {
    name: "Allarmi attivi · numero",
    unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_alarms_count`,
    state_topic: ctx.topics.alarmsCount,
    state_class: "measurement",
    icon: "mdi:alert-circle-outline",
    entity_category: "diagnostic",
    availability_topic: ctx.topics.availability,
    device: deviceBlock(ctx),
  },
});

/**
 * Discovery for every I/O channel on the master, each slave base and each
 * U-module:
 *   • base (master / slaveN) RZ 1..8|12 → binary_sensor (zone relays)
 *   • base RELAY 1..4|6 → binary_sensor
 *   • base DI 1..4|5 → binary_sensor
 *   • umodule RELAY 1..4 → binary_sensor
 *   • umodule DI 1..4 → binary_sensor
 *   • umodule AI 1..4 → sensor (°C, may be null)
 *   • umodule AO → sensor (%, modulating output)
 *
 * Channel labels are generic. AI 1/2 on a mixed-circuit installation are
 * typically mandata/ritorno but we don't assume — rename in HA per wiring.
 */
export const buildIODiscovery = (
  ctx: DiscoveryContext,
  io: IOSnapshot,
): DiscoveryMessage[] => {
  const msgs: DiscoveryMessage[] = [];
  const ioTopic = ctx.topics.io;

  // All I/O entities except temperatures (AI °C) go in the "diagnostic"
  // section of the HA device card — they're internal signals, not primary
  // controls/measurements.
  const binarySensor = (
    suffix: string,
    name: string,
    template: string,
    icon?: string,
  ): DiscoveryMessage => ({
    topic: `${ctx.prefix}/binary_sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${suffix}/config`,
    payload: {
      name,
      unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${suffix}`,
      state_topic: ioTopic,
      value_template: template,
      payload_on: "1",
      payload_off: "0",
      entity_category: "diagnostic",
      ...(icon ? { icon } : {}),
      availability_topic: ctx.topics.availability,
      device: deviceBlock(ctx),
    },
  });

  const sensor = (
    suffix: string,
    name: string,
    template: string,
    unit: string,
    deviceClass?: string,
    icon?: string,
  ): DiscoveryMessage => ({
    topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${suffix}/config`,
    payload: {
      name,
      unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${suffix}`,
      state_topic: ioTopic,
      value_template: template,
      unit_of_measurement: unit,
      state_class: "measurement",
      entity_category: "diagnostic",
      ...(deviceClass ? { device_class: deviceClass } : {}),
      ...(icon ? { icon } : {}),
      availability_topic: ctx.topics.availability,
      device: deviceBlock(ctx),
    },
  });

  // Base stations: the master, then each slave of a multi-base install.
  // RZ (zone-actuator relays), RELAY and DI — as many channels as the device
  // reports (8 or 12 RZ, 4 or 6 relays, 4 or 5 DIs depending on the model).
  const bases: [string, string, string, BaseIO][] = [
    ["master", "Master", "value_json.master", io.master],
    ...Object.entries(io.slaves ?? {}).map(
      ([key, b]): [string, string, string, BaseIO] => [
        key.replace(/[^A-Za-z0-9]+/g, "_").toLowerCase(),
        key.replace(/^slave/, "Slave "),
        `value_json.slaves['${key}']`,
        b,
      ],
    ),
  ];
  for (const [slug, pretty, path, b] of bases) {
    for (let i = 0; i < b.rz.length; i++) {
      msgs.push(
        binarySensor(
          `${slug}_rz_${i + 1}`,
          `${pretty} · Zona ${i + 1} (RZ)`,
          `{{ ${path}.rz[${i}] | int }}`,
          "mdi:valve",
        ),
      );
    }
    for (let i = 0; i < b.relay.length; i++) {
      msgs.push(
        binarySensor(
          `${slug}_relay_${i + 1}`,
          `${pretty} · Relè ${i + 1}`,
          `{{ ${path}.relay[${i}] | int }}`,
          "mdi:electric-switch",
        ),
      );
    }
    for (let i = 0; i < b.di.length; i++) {
      msgs.push(
        binarySensor(
          `${slug}_di_${i + 1}`,
          `${pretty} · Ingresso ${i + 1} (DI)`,
          `{{ ${path}.di[${i}] | int }}`,
          "mdi:electric-switch-closed",
        ),
      );
    }
  }

  // Each U-module: relays, DIs, AIs (°C), AO (%).
  for (const [key, um] of Object.entries(io.umodules)) {
    const slug = key.replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
    const pretty = key.replace(/^umodule/, "Modulo-U ");
    const pathPrefix = `value_json.umodules['${key}']`;

    for (let i = 0; i < um.relay.length; i++) {
      msgs.push(
        binarySensor(
          `${slug}_relay_${i + 1}`,
          `${pretty} · Relè ${i + 1}`,
          `{{ ${pathPrefix}.relay[${i}] | int }}`,
          "mdi:electric-switch",
        ),
      );
    }
    for (let i = 0; i < um.di.length; i++) {
      msgs.push(
        binarySensor(
          `${slug}_di_${i + 1}`,
          `${pretty} · Ingresso ${i + 1} (DI)`,
          `{{ ${pathPrefix}.di[${i}] | int }}`,
          "mdi:electric-switch-closed",
        ),
      );
    }
    for (let i = 0; i < um.aiC.length; i++) {
      msgs.push({
        topic: `${ctx.prefix}/sensor/rehau_${ctx.installationSlug}_${ctx.deviceId}_${slug}_ai_${i + 1}/config`,
        payload: {
          // AI temperatures are kept OUT of the diagnostic section — they're
          // primary measurements (mandata/ritorno etc.) worth dashboarding.
          name: `${pretty} · AI ${i + 1} (temperatura)`,
          unique_id: `rehau_${ctx.installationSlug}_${ctx.deviceId}_${slug}_ai_${i + 1}`,
          state_topic: ioTopic,
          // An input without a probe reads "--°C" → null. Render "None", the
          // only value HA's MQTT sensor treats as "no reading": any other text
          // (e.g. 'unknown') is rejected for a temperature sensor (#80).
          value_template:
            `{% set v = ${pathPrefix}.aiC[${i}] %}` +
            `{% if v is none %}None{% else %}{{ v }}{% endif %}`,
          unit_of_measurement: "°C",
          device_class: "temperature",
          state_class: "measurement",
          availability_topic: ctx.topics.availability,
          device: deviceBlock(ctx),
        },
      });
    }
    msgs.push(
      sensor(
        `${slug}_ao`,
        `${pretty} · AO (modulazione)`,
        `{{ ${pathPrefix}.aoPct }}`,
        "%",
        undefined,
        "mdi:gauge",
      ),
    );
  }

  return msgs;
};

/**
 * Up to 6.2.1 the I/O parser read every "Slave N" section as a U-module, so
 * HA got a fake "Modulo-U N" (relays 1-4, DIs 1-4, AO) holding the slave's
 * signals (#81). Those retained discovery configs outlive the fix and keep
 * the entities around with frozen values. For every slave that has no real
 * U-module with the same index, clear them (empty retained payload = HA
 * removes the entity). Idempotent; harmless when they were never published.
 */
export const buildLegacySlaveUmoduleCleanup = (
  ctx: DiscoveryContext,
  io: IOSnapshot | null,
): DiscoveryMessage[] => {
  if (!io?.slaves) return [];
  const base = `rehau_${ctx.installationSlug}_${ctx.deviceId}`;
  const msgs: DiscoveryMessage[] = [];
  for (const key of Object.keys(io.slaves)) {
    const n = key.replace(/^slave/, "");
    const um = `umodule${n}`;
    if (io.umodules[um]) continue;
    for (let i = 1; i <= 4; i++) {
      msgs.push({ topic: `${ctx.prefix}/binary_sensor/${base}_${um}_relay_${i}/config`, payload: "" });
      msgs.push({ topic: `${ctx.prefix}/binary_sensor/${base}_${um}_di_${i}/config`, payload: "" });
    }
    msgs.push({ topic: `${ctx.prefix}/sensor/${base}_${um}_ao/config`, payload: "" });
  }
  return msgs;
};

export const buildAllDiscovery = (
  ctx: DiscoveryContext,
  rooms: Room[],
  system: SystemState,
  io: IOSnapshot | null,
): DiscoveryMessage[] => [
  buildOutdoorSensor(ctx),
  buildOperatingModeSelect(ctx),
  buildEnergyLevelSelect(ctx),
  buildAlarmsBinarySensor(ctx),
  buildAlarmsCountSensor(ctx),
  ...(ctx.exposeCalibration ? [buildOutdoorOffsetSensor(ctx)] : []),
  ...rooms.flatMap((r) => {
    const msgs: DiscoveryMessage[] = [
      buildRoomClimate(ctx, r, system),
      buildRoomTemperatureSensor(ctx, r),
      buildRoomHumiditySensor(ctx, r),
      buildRoomLockSwitch(ctx, r),
      buildRoomAutoStartSwitch(ctx, r),
      buildRoomWindowDetectionSwitch(ctx, r),
    ];
    if (r.hasLight) msgs.push(buildRoomLightSwitch(ctx, r));
    // Only rooms whose unit actually has a remote sensor get the entity.
    if (r.remoteTemperature !== null) msgs.push(buildRoomRemoteTemperatureSensor(ctx, r));
    if (r.hasFan) {
      msgs.push(buildRoomFanRunningSensor(ctx, r));
      msgs.push(buildRoomFanSpeedSensor(ctx, r));
    }
    if (r.hasFlap) msgs.push(buildRoomFlapSensor(ctx, r));
    if (ctx.exposeCalibration) {
      msgs.push(buildRoomTempCalibrationSensor(ctx, r));
      msgs.push(buildRoomHumidityCalibrationSensor(ctx, r));
    }
    return msgs;
  }),
  ...(io ? buildIODiscovery(ctx, io) : []),
];
