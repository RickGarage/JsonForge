import { Container } from "../../di/Container";
import { ServiceRegistry } from "../../base/ServiceRegistry";
import { Service } from "../../base/Service";
import { ProjectService } from "../../services/ProjectService";
import { HistoryService } from "../../services/HistoryService";
import { SelectionService } from "../../services/SelectionService";
import { BindingService } from "../../services/BindingService";
import { ElementBootstrap } from "../../element/ElementBootstrap";

/** Minimal stand-ins for services that touch IndexedDB / textures. */
class FakeTextureService extends Service {
  public static readonly NAME = "TextureService";
  public getName(): string {
    return "TextureService";
  }
  public list(): Array<{ id: string; name: string; source: string; width: number; height: number; nineSlice: number[] }> {
    return [
      {
        id: "vanilla:test_texture",
        name: "textures/ui/test_texture",
        source: "vanilla",
        width: 16,
        height: 16,
        nineSlice: [0, 0, 0, 0]
      }
    ];
  }
}

class FakePersistenceService extends Service {
  public static readonly NAME = "PersistenceService";
  public getName(): string {
    return "PersistenceService";
  }
  public async getTexture(): Promise<null> {
    return null;
  }
  public async listTextures(): Promise<unknown[]> {
    return [];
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
    ...(includeTextureStubs ? [new FakeTextureService(), new FakePersistenceService()] : [])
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
