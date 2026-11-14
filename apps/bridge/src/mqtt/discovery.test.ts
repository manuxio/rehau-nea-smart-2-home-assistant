import { seedRooms, seedSystem } from "@rehau/types/mocks";
import { describe, expect, it } from "vitest";
import { buildAllDiscovery, type DiscoveryContext } from "./discovery.js";
import { topics } from "./topics.js";

const ctx: DiscoveryContext = {
  prefix: "homeassistant",
  topics: topics({ base: "rehau", installationSlug: "casa", deviceId: "dev1" }),
  deviceId: "dev1",
  installationName: "Casa",
  installationSlug: "casa",
  fwVersion: "6.15",
  exposeCalibration: false,
};

const remoteSensorTopics = (rooms: typeof seedRooms): string[] =>
  buildAllDiscovery(ctx, rooms, seedSystem, null)
    .map((m) => m.topic)
    .filter((t) => t.endsWith("_remote_temperature/config"));

describe("remote temperature discovery", () => {
  it("publishes no remote temperature sensor for rooms without a remote sensor", () => {
    expect(remoteSensorTopics(seedRooms.map((r) => ({ ...r, remoteTemperature: null })))).toEqual([]);
  });

  it("publishes one sensor per room that reports a remote temperature", () => {
    const [first, ...rest] = seedRooms;
    const rooms = [{ ...first!, remoteTemperature: 23.8 }, ...rest.map((r) => ({ ...r, remoteTemperature: null }))];
    const msgs = buildAllDiscovery(ctx, rooms, seedSystem, null).filter((m) =>
      m.topic.endsWith("_remote_temperature/config"),
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.payload).toMatchObject({
      device_class: "temperature",
      state_class: "measurement",
      unit_of_measurement: "°C",
      state_topic: ctx.topics.roomState(first!.id),
    });
  });
});

describe("room temperature discovery", () => {
  it("publishes one temperature sensor per room on the room state topic", () => {
    const msgs = buildAllDiscovery(ctx, seedRooms, seedSystem, null).filter((m) =>
      /_r-[^/]*_temperature\/config$/.test(m.topic) && !m.topic.endsWith("_remote_temperature/config"),
    );
    expect(msgs).toHaveLength(seedRooms.length);
    for (const [i, m] of msgs.entries()) {
      expect(m.payload).toMatchObject({
        device_class: "temperature",
        state_class: "measurement",
        unit_of_measurement: "°C",
        state_topic: ctx.topics.roomState(seedRooms[i]!.id),
      });
    }
  });
});

describe("templates for missing values (#80)", () => {
  // Two U-modules with unconnected analog inputs ("--°C" → null).
  const io = {
    master: { rz: [0, 1, 0, 0], relay: [0, 0], di: [0] },
    umodules: {
      umodule0: { relay: [0, 0, 0, 0], di: [0, 0, 0, 0], aiC: [null, null, 21.5, null], aoPct: 0 },
      umodule1: { relay: [0, 0, 0, 0], di: [0, 0, 0, 0], aiC: [18.2, 30.1, null, null], aoPct: 0 },
    },
  };
  const rooms = seedRooms.map((r, i) => ({ ...r, remoteTemperature: i === 0 ? 23.8 : null }));
  const templates = buildAllDiscovery({ ...ctx, exposeCalibration: true }, rooms, seedSystem, io).flatMap((m) =>
    Object.entries(m.payload as Record<string, unknown>)
      .filter(([k, v]) => k.endsWith("template") && typeof v === "string")
      .map(([k, v]) => ({ topic: m.topic, key: k, tpl: v as string })),
  );

  it("never renders the text 'unknown', which HA rejects for numeric entities", () => {
    expect(templates.filter((t) => /unknown/.test(t.tpl))).toEqual([]);
  });

  it("renders None for every null branch", () => {
    const nullBranches = templates.filter((t) => /is none %\}/.test(t.tpl));
    expect(nullBranches.length).toBeGreaterThan(0);
    for (const t of nullBranches) {
      expect(t.tpl, `${t.topic} ${t.key}`).toMatch(/is none %\}None\{%/);
    }
  });

  it("still publishes a sensor for every AI channel, connected or not", () => {
    const ai = templates.filter((t) => /_ai_\d\/config$/.test(t.topic));
    expect(ai).toHaveLength(8);
  });
});
