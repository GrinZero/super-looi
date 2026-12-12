import { View } from "nsh";
import type { HomeAppliance, HomeSourceId } from "../generated/looi-ui-shared.js";
import type { createAppStore, HomeSubView } from "../store";
import { RetainedPage } from "./RetainedPage";
import { XiaomiVideoLoginFlow } from "./XiaomiVideoLoginFlow";
import { createHomeController } from "./home/home-actions";
import { HomeApplianceDetailView } from "./home/HomeApplianceDetailView";
import { HomeDevicesView } from "./home/HomeDevicesView";
import { HomeServicesView } from "./home/HomeServicesView";

export function HomeSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  modeTab?: HomeSourceId | (() => HomeSourceId);
}) {
  const ctrl = createHomeController(props.store);

  const subView = (): HomeSubView =>
    typeof props.store.homeSubView === "function" ? props.store.homeSubView() : "services";

  const inspectedId = (): string | null =>
    typeof props.store.homeInspectedApplianceId === "function"
      ? props.store.homeInspectedApplianceId()
      : null;

  const inspectedAppliance = (): HomeAppliance | undefined => {
    const id = inspectedId();
    if (!id) return undefined;
    return ctrl.dashboard().allAppliances.find((a) => a.id === id);
  };

  return (
    <View class="flex-1 bg-background" style={{ minHeight: 0 }}>
      <RetainedPage active={subView() === "devices" && !inspectedAppliance()}>
        <HomeDevicesView ctrl={ctrl} />
      </RetainedPage>
      <RetainedPage active={subView() === "services"}>
        <HomeServicesView ctrl={ctrl} modeTab={props.modeTab} />
      </RetainedPage>
      <RetainedPage active={subView() === "video_login"}>
        <XiaomiVideoLoginFlow store={props.store} />
      </RetainedPage>
      <If when={subView() === "devices" && Boolean(inspectedAppliance())}>
        <Each
          of={inspectedAppliance() ? [inspectedAppliance()!] : []}
          key={(appliance) => appliance.id}
        >
          {(app) => <HomeApplianceDetailView ctrl={ctrl} appliance={app} />}
        </Each>
      </If>
    </View>
  );
}
