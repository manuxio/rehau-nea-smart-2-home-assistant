import { seedRooms, seedSystem } from "@rehau/types/mocks";
import { describe, expect, it } from "vitest";
import { buildAllDiscovery, buildLegacySlaveUmoduleCleanup, type DiscoveryContext } from "./discovery.js";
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

describe("slave base I/O (#81)", () => {
  const io = {
    master: { rz: [0, 0, 0, 0, 0, 0, 0, 0], relay: [0, 0, 0, 0], di: [0, 0, 0, 0] },
    slaves: {
      slave1: { rz: [0, 1, 0, 0, 0, 0, 0, 0], relay: [0, 0, 0, 0], di: [0, 0, 0, 0] },
      slave2: {
        rz: [0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0],
        relay: [0, 0, 0, 0, 0, 0],
        di: [0, 0, 0, 0, 0],
      },
    },
    umodules: {},
  };
  const msgs = buildAllDiscovery(ctx, [], seedSystem, io);
  const find = (suffix: string) =>
    msgs.find((m) => m.topic === `homeassistant/binary_sensor/rehau_casa_dev1_${suffix}/config`);

  it("publishes one binary_sensor per slave channel", () => {
    const count = (re: RegExp) => msgs.filter((m) => re.test(m.topic)).length;
    expect(count(/_master_(rz|relay|di)_\d+\/config$/)).toBe(16);
    expect(count(/_slave1_(rz|relay|di)_\d+\/config$/)).toBe(16);
    expect(count(/_slave2_(rz|relay|di)_\d+\/config$/)).toBe(23);
  });

  it("reads each slave from its own slice of the io topic", () => {
    const p = find("slave2_rz_12")?.payload as Record<string, unknown>;
    expect(p.name).toBe("Slave 2 · Zona 12 (RZ)");
    expect(p.value_template).toBe("{{ value_json.slaves['slave2'].rz[11] | int }}");
    expect(p.state_topic).toBe(ctx.topics.io);
  });

  it("keeps the master entity ids unchanged", () => {
    const p = find("master_rz_1")?.payload as Record<string, unknown>;
    expect(p.unique_id).toBe("rehau_casa_dev1_master_rz_1");
    expect(p.value_template).toBe("{{ value_json.master.rz[0] | int }}");
  });
});

describe("cleanup of the fake U-modules 6.2.1 created from slave sections (#81)", () => {
  const slave = { rz: [0], relay: [0, 0, 0, 0], di: [0, 0, 0, 0] };
  const umodule = { relay: [0, 0, 0, 0], di: [0, 0, 0, 0], aiC: [], aoPct: 0 };

  it("clears relay/DI/AO configs of umoduleN for each slaveN", () => {
    const msgs = buildLegacySlaveUmoduleCleanup(ctx, {
      master: slave, slaves: { slave1: slave, slave2: slave }, umodules: {},
    });
    expect(msgs).toHaveLength(18);
    expect(msgs.every((m) => m.payload === "")).toBe(true);
    expect(msgs.map((m) => m.topic)).toContain("homeassistant/binary_sensor/rehau_casa_dev1_umodule2_relay_4/config");
    expect(msgs.map((m) => m.topic)).toContain("homeassistant/sensor/rehau_casa_dev1_umodule1_ao/config");
  });

  it("leaves a real U-module with the same index alone", () => {
    const msgs = buildLegacySlaveUmoduleCleanup(ctx, {
      master: slave, slaves: { slave1: slave }, umodules: { umodule1: umodule },
    });
    expect(msgs).toEqual([]);
  });

  it("does nothing on a single-base install", () => {
    expect(buildLegacySlaveUmoduleCleanup(ctx, { master: slave, umodules: {} })).toEqual([]);
    expect(buildLegacySlaveUmoduleCleanup(ctx, null)).toEqual([]);
  });
});
