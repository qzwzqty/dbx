<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/composables/useToast";
import { cachedConnectionIntrospectionLevel, loadConnectionIntrospectionLevel, updateConnectionIntrospectionLevel } from "@/lib/introspection/connectionIntrospectionSettings";
import type { IntrospectionLevel } from "@/lib/backend/tauri";

const props = defineProps<{
  open: boolean;
  connectionId: string;
  connectionName: string;
}>();
const emit = defineEmits<{
  "update:open": [value: boolean];
  saved: [level: IntrospectionLevel];
}>();

const { t } = useI18n();
const { toast } = useToast();
const level = ref<IntrospectionLevel>(1);
const loading = ref(false);
const saving = ref(false);
let loadSerial = 0;

const levelOptions: readonly IntrospectionLevel[] = [1, 2, 3];

watch(
  [() => props.open, () => props.connectionId],
  ([isOpen, connectionId]) => {
    if (!isOpen || !connectionId) return;
    const serial = ++loadSerial;
    loading.value = true;
    saving.value = false;
    level.value = cachedConnectionIntrospectionLevel(connectionId) ?? 1;
    void loadConnectionIntrospectionLevel(connectionId).then((loaded) => {
      if (serial !== loadSerial || !props.open || props.connectionId !== connectionId) return;
      level.value = loaded;
      loading.value = false;
    });
  },
  { immediate: true },
);

function close(): void {
  if (saving.value) return;
  emit("update:open", false);
}

async function save(): Promise<void> {
  if (saving.value || !props.connectionId) return;
  saving.value = true;
  try {
    await updateConnectionIntrospectionLevel(props.connectionId, level.value);
    toast(t("connection.introspectionLevelSaved", { name: props.connectionName, level: level.value }), 3000);
    emit("saved", level.value);
    emit("update:open", false);
  } catch (error) {
    toast(t("connection.introspectionLevelSaveFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="(value: boolean) => value && emit('update:open', true)">
    <DialogContent class="sm:max-w-[420px]" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle>{{ t("connection.introspectionLevelDialogTitle", { name: connectionName }) }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-2 py-2">
        <label v-for="option in levelOptions" :key="option" class="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors" :class="level === option ? 'border-primary bg-accent' : 'hover:bg-accent/50'">
          <input v-model="level" type="radio" name="introspection-level" :value="option" :disabled="saving || loading" class="accent-primary" />
          <span>{{ t(`connection.introspectionLevel${option}`) }}</span>
        </label>
        <p class="pt-1 text-xs text-muted-foreground">{{ t("connection.introspectionLevelHint") }}</p>
      </div>
      <DialogFooter class="gap-2">
        <Button variant="outline" size="sm" :disabled="saving" @click="close">{{ t("common.cancel") }}</Button>
        <Button size="sm" :disabled="saving || loading" @click="save">{{ t("common.save") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
