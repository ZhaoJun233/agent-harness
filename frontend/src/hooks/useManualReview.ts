import { useEffect, useState } from "react";
import { readManualReview } from "../services/manualReview";

export function useManualReview(workspaceId: string, agentId: string) {
  const [review, setReview] = useState<Awaited<ReturnType<typeof readManualReview>>>(null);
  const [message, setMessage] = useState("正在读取…");
  useEffect(() => {
    const controller = new AbortController();
    setReview(null);
    setMessage("正在读取…");
    void readManualReview(workspaceId, agentId, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setReview(result);
        setMessage("本次会话暂无手动验证输出");
      },
      () => {
        if (!controller.signal.aborted) setMessage("无法读取手动验证输出");
      },
    );
    return () => controller.abort();
  }, [workspaceId, agentId]);
  return { review, message };
}
