import { Container } from "../../di/Container";
import { ServiceRegistry } from "../../base/ServiceRegistry";
import { Service } from "../../base/Service";
import { ProjectService } from "../../services/ProjectService";
import { HistoryService } from "../../services/HistoryService";
import { SelectionService } from "../../services/SelectionService";
import { BindingService } from "../../services/BindingService";
import { PresetService } from "../../services/PresetService";
import { AddonExportService } from "../../services/AddonExportService";
import { NotificationService } from "../../notifications/NotificationService";
import { ElementBootstrap } from "../../element/ElementBootstrap";
import { FileFilter, FileHandle } from "../../../platform/PlatformBridge";

export interface FakeTextureMeta {
  id: string;
  name: string;
  source: string;
  width: number;
  height: number;
  nineSlice: number[];
  url?: string;
}

/** In-memory stand-in for TextureService (no IndexedDB / DOM URLs). */
class FakeTextureService extends Service {
  public static readonly NAME = "TextureService";
  private readonly textures = new Map<string, FakeTextureMeta>([
    [
      "vanilla:test_texture",
      {
        id: "vanilla:test_texture",
        name: "textures/ui/test_texture",
        source: "vanilla",
        width: 16,
        height: 16,
        nineSlice: [0, 0, 0, 0]
      }
    ]
  ]);
  private counter = 0;

  public getName(): string {
    return "TextureService";
  }
  public list(): FakeTextureMeta[] {
    return [...this.textures.values()];
  }
  public get(id: string): FakeTextureMeta | undefined {
    return this.textures.get(id);
  }
  public findByName(name: string): FakeTextureMeta | undefined {
    for (const meta of this.textures.values()) if (meta.name === name) return meta;
    return undefined;
  }
  public async upload(file: File): Promise<FakeTextureMeta> {
    const id = `user:tex-${++this.counter}`;
    const meta: FakeTextureMeta = {
      id,
      name: `textures/imported/${file.name.replace(/\.[^.]+$/, "")}`,
      source: "user",
      width: 32,
      height: 32,
      nineSlice: [0, 0, 0, 0]
    };
    this.textures.set(id, meta);
    return meta;
  }
  public async remove(id: string): Promise<void> {
    const meta = this.textures.get(id);
    if (meta && meta.source !== "user") return;
    this.textures.delete(id);
  }
  public setNineSlice(id: string, value: [number, number, number, number]): void {
    const meta = this.textures.get(id);
    if (meta) meta.nineSlice = value;
  }
  public async getBytes(): Promise<Uint8Array | null> {
    return new Uint8Array([137, 80, 78, 71]);
  }
}

interface FakeProjectRow {
  id: string;
  name: string;
  updatedAt: number;
  data: unknown;
}

/** In-memory stand-in for PersistenceService (projects + settings + textures). */
class FakePersistenceService extends Service {
  public static readonly NAME = "PersistenceService";
  private readonly projects = new Map<string, FakeProjectRow>();
  private readonly settings = new Map<string, unknown>();

  public getName(): string {
    return "PersistenceService";
  }
  public async putProject(id: string, name: string, data: unknown): Promise<void> {
    this.projects.set(id, { id, name, data, updatedAt: Date.now() });
  }
  public async getProject(id: string): Promise<FakeProjectRow | null> {
    return this.projects.get(id) ?? null;
  }
  public async listProjects(): Promise<FakeProjectRow[]> {
    return [...this.projects.values()];
  }
  public async deleteProject(id: string): Promise<void> {
    this.projects.delete(id);
  }
  public async putSetting(key: string, value: unknown): Promise<void> {
    this.settings.set(key, value);
  }
  public async getSetting<T>(key: string): Promise<T | null> {
    return (this.settings.get(key) as T | undefined) ?? null;
  }
  public async getTexture(): Promise<null> {
    return null;
  }
  public async listTextures(): Promise<unknown[]> {
    return [];
  }
}

export interface SavedFileRecord {
  kind: "text" | "binary";
  name: string;
  content?: string;
  bytes?: number;
}

/** Records file dialog outcomes instead of touching the disk/OS dialogs. */
export class FakeFileService extends Service {
  public static readonly NAME = "FileService";
  public readonly saved: SavedFileRecord[] = [];
  /** Content returned by the next openFile() call (null = user cancels). */
  public openResult: { handle: FileHandle; content: string } | null = null;
  /** When true, the next save is cancelled by the "user". */
  public cancelNextSave = false;

  public getName(): string {
    return "FileService";
  }
  public async openFile(_filters?: FileFilter[]): Promise<{ handle: FileHandle; content: string } | null> {
    return this.openResult;
  }
  public async saveFile(content: string, suggestedName?: string): Promise<FileHandle | null> {
    if (this.cancelNextSave) {
      this.cancelNextSave = false;
      return null;
    }
    const name = suggestedName ?? "saved.json";
    this.saved.push({ kind: "text", name, content });
    return { kind: "file", name, path: `/fake/${name}` };
  }
  public async saveBinaryFile(data: Uint8Array, suggestedName?: string): Promise<FileHandle | null> {
    if (this.cancelNextSave) {
      this.cancelNextSave = false;
      return null;
    }
    const name = suggestedName ?? "saved.bin";
    this.saved.push({ kind: "binary", name, bytes: data.length });
    return { kind: "file", name, path: `/fake/${name}` };
  }
  public async writeTo(): Promise<void> {
    /* recorded saves are enough for tests */
  }
}

export interface FakeWorld {
  path: string;
  name: string;
  folder: string;
}

/** Stand-in for WorldInstallService: fixed world list, records installs. */
export class FakeWorldInstallService extends Service {
  public static readonly NAME = "WorldInstallService";
  public readonly installs: Array<{ world: string; filename: string }> = [];
  public readonly worlds: FakeWorld[] = [
    { path: "/fake/worlds/Prime World", name: "Prime World", folder: "PrimeWorld" },
    { path: "/fake/worlds/Survival", name: "Survival", folder: "Survival" }
  ];

  public getName(): string {
    return "WorldInstallService";
  }
  public async listWorlds(): Promise<FakeWorld[]> {
    return this.worlds;
  }
  public async install(
    result: { filename: string },
    world: FakeWorld
  ): Promise<{ world: FakeWorld; packs: string[] }> {
    this.installs.push({ world: world.name, filename: result.filename });
    return { world, packs: [result.filename.replace(/\.[^.]+$/, "")] };
  }
}

/**
 * Registers fresh services in the singleton registry. `Container.boot` only
 * runs once per process, so tests register directly.
 */
export async function installCoreServices(includeTextureStubs = true): Promise<void> {
  ElementBootstrap.registerDefaults();
  const registry = ServiceRegistry.get();
  const services: Service[] = [
    new ProjectService(),
    new HistoryService(),
    new SelectionService(),
    new BindingService(),
    new PresetService(),
    new AddonExportService(),
    new NotificationService(),
    ...(includeTextureStubs
      ? [new FakeTextureService(), new FakePersistenceService(), new FakeFileService(), new FakeWorldInstallService()]
      : [])
  ];
  for (const service of services) {
    if (registry.has(service.getName())) registry.unregister(service.getName());
    registry.register(service);
    await service.onLoad();
    await service.onEnable();
  }
}

export function coreServices() {
  return {
    project: Container.resolve<ProjectService>(ProjectService.NAME),
    history: Container.resolve<HistoryService>(HistoryService.NAME),
    selection: Container.resolve<SelectionService>(SelectionService.NAME)
  };
}

export function fakeFiles(): FakeFileService {
  return Container.resolve<FakeFileService>(FakeFileService.NAME);
}

export function fakeWorlds(): FakeWorldInstallService {
  return Container.resolve<FakeWorldInstallService>(FakeWorldInstallService.NAME);
}

export function notifications(): NotificationService {
  return Container.resolve<NotificationService>(NotificationService.NAME);
}
