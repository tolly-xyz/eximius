type MessageAction = "getPosts";

type InboundMessage = {
  id: number;
  action: MessageAction;
};

type OutboundMessage = {
  id: number;
  data: string;
  error: boolean;
};
