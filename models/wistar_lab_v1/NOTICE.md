# Wistar Lab V1 · aviso de procedência

O artefato `pose.onnx` é a variante C do Wistar Lab V1, disponibilizada sob Apache 2.0. Ele incorpora pesos derivados de [timm/resnet50.a1_in1k](https://huggingface.co/timm/resnet50.a1_in1k), que o upstream distribui sob Apache 2.0. Preserve esses avisos ao redistribuir o modelo.

A equipe do Behavior Tracker ajustou a inicialização para estimar `nose`, `head_midpoint`, `neck` e `tail_base` em ratos Wistar. O treino usou DeepLabCut e o grafo ONNX incorpora a normalização RGB, a arquitetura ResNet-50, os heads e a decodificação de pose. A release distribui o grafo com seus pesos e a documentação de licença. Vídeos, imagens, anotações e checkpoints de treinamento fazem parte do acervo privado.

Modo experimental para Campo Aberto e Labirinto Radial. A validade científica em animais e sessões independentes permanece pendente.
