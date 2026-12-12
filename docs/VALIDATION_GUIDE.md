# Procedimentos de validação com dados próprios

Este guia preserva os procedimentos reutilizáveis do piloto de desenvolvimento,
sem distribuir seus vídeos, seleção de frames, anotações ou resultados privados.
Use somente dados cuja utilização esteja autorizada e mantenha entradas e saídas
de pesquisa em `private/`, `datasets/` ou `training-runs/`. As condições de acesso
estão no [DATASET_CARD.md](research/DATASET_CARD.md).

## Referência humana

Defina os pontos anatômicos, visibilidade, oclusão, categorias e critérios de
exclusão antes da anotação. Preserve SHA-256 do vídeo, protocolo, dimensões,
timestamps, identificação de animal/sessão e a separação de treino/validação/teste.
Reserve gravações independentes antes de ajustar parâmetros; não trate frames
adjacentes do mesmo vídeo como amostras independentes.

O editor de referência humana implementa importação de manifesto e conferência
de vídeo, rascunho, envio à revisão e aprovação/rejeição por outro identificador.
A identidade é declarada no formulário: a auditoria deve verificar quem utilizou
cada identificador. Os observadores devem trabalhar independentemente, sem
consultar as predições. Registre discordâncias antes da adjudicação e preserve
as exportações CSV/JSON e o histórico. O fluxo e os controles disponíveis dependem
da interface do protocolo; veja [o estado da implementação](IMPLEMENTATION_STATUS.md).

### Conjunto de Campo Aberto por animal e sessão

Crie um catálogo em diretório privado com `scripts/behavior/oft_dataset_registry.py inspect PASTA_DE_VIDEOS DIRETORIO_NOVO --ffprobe FFPROBE`.
O catálogo registra o SHA-256 do original, a orientação de exibição, os metadados técnicos e os PTS. Importe `annotation-plan.json` em **Arquivos › Referência humana** do experimento correspondente para anotar os quadros selecionados por tempo. O plano inicia com a partição pendente. Os cinco pontos são focinho, centro da cabeça, nuca, meio do dorso e base da cauda. Registre a visibilidade sem coordenadas quando o ponto não puder ser reconhecido diretamente. Preserve as definições das referências históricas.

Quando há mais de um experimento correspondente, use **Gravação do plano** para trocar de vídeo. O plano permanece carregado durante a sessão. O aplicativo reabre o original em cache após conferir o SHA-256 dos bytes. Se ele estiver indisponível, selecione o original manualmente. **Enviar e avançar** passa para o próximo ponto planejado que aquele anotador ainda precisa enviar. Pontos enviados ou aprovados entram na contagem de progresso, e rascunhos continuam pendentes.

Para anotar uma coleção de Campo Aberto, selecione **Anotar conjunto de vídeos** na tela de experimentos. Abra o plano e a pasta dos originais uma vez. **Gravação do plano** troca de vídeo mantendo o anotador e o revisor. O aplicativo usa o nome do arquivo para localizar o candidato e confere seu SHA-256 antes de abrir o editor. A verificação lê apenas o vídeo selecionado, em blocos, e usa o original no local em que foi selecionado. Cada gravação salva as anotações pelo hash e exporta o mesmo JSON de referência humana. Referências anteriormente armazenadas em um experimento continuam acessíveis em **Arquivos › Referência humana** daquele experimento.

Revise `review.csv` com o registro de laboratório. Use IDs consistentes de animal e sessão, informe a condição e registre a fonte da confirmação em `evidence`. Use `origin_group` para versões da mesma gravação que têm hashes diferentes. Em `prior_use`, `development` identifica material já usado para treino ou ajuste, `independent` exige independência confirmada dos modelos e critérios em avaliação e `unknown` mantém a gravação fora da seleção de teste. A opção `--development-evidence` carrega evidências já conhecidas por SHA-256.

Execute `scripts/behavior/oft_dataset_registry.py freeze CATALOGO_JSON REVISAO_CSV DIRETORIO_NOVO` para gravar `splits.json` e o plano com as partições definidas. A divisão aproximada 60/20/20 se aplica a grupos ligados por animal, sessão, hash ou origem. A quantidade de vídeos por partição pode variar. Use o mesmo arquivo como `--splits` em `scripts/behavior/build_oft_dataset.py` para manter a partição dos intervalos comportamentais. Reserve as referências de teste para a avaliação final. Anote também intervalos contínuos em um protocolo próprio para avaliar eventos e duração do rearing.

Para acrescentar exemplos de treino difíceis, use a execução local concluída e congelada para aquela gravação. O seletor procura quadros com caixa utilizável, alterna entre sinais de dificuldade e exige distância mínima dos quadros já planejados. Quando existe um artefato Wistar Lab verificável, também considera baixa confiança anatômica e possíveis discordâncias de orientação com a silhueta. O comando usa 10 quadros adicionais por gravação de treino e 0,75 s de separação por padrão.

```sh
python scripts/behavior/select_oft_annotation_frames.py \
  --catalog CATALOGO_JSON --splits SPLITS_JSON --tracking-run VIDEO_TREINO=EXECUCAO_LOCAL \
  --output DIRETORIO_PRIVADO_DA_RODADA
```

Importe o novo `annotation-plan.json` em **Anotar conjunto de vídeos**. Na próxima rodada, passe o plano anterior por `--previous`. Os quadros de validação e teste permanecem iguais aos do plano congelado, e a seleção por rastreamento aceita apenas vídeos da partição de treino. `selection-audit.json` registra os sinais e a procedência para o curador. O editor recebe somente os dados de localização do quadro, para o observador marcar os pontos sem conhecer as previsões.

Após congelar a divisão, importe o novo plano no editor para carregar o ID de animal revisado. Em **Anotar conjunto de vídeos**, use **Exportar referências de desenvolvimento** para reunir as aprovações de treino e validação. **Exportar referências de teste** gera outro arquivo quando os cinco pontos de todos os quadros de teste estiverem aprovados. As duas opções podem ser usadas com os originais fechados. O exportador de pose confere cada referência com o catálogo e extrai os PNGs dos originais.

```sh
python scripts/behavior/build_oft_pose_dataset.py \
  --catalog CATALOGO_JSON --splits SPLITS_JSON --video-folder ORIGINAIS \
  --reference oft-referencias-development.json --output DIRETORIO_PRIVADO_NOVO
```

**Exportar JSON** continua disponível por gravação. Passe cada arquivo individual com `--reference` se trabalhar nesse formato. O modo padrão exporta treino e validação, identifica a partição de cada imagem e registra a origem do rótulo, o PTS e o hash da imagem. Pontos oclusos, fora do quadro, incertos ou sem anotação permanecem sem coordenadas. Para o teste final, use `--partition test` em outro diretório com `oft-referencias-test.json`. O exportador verifica o SHA-256 do original e o PTS usado na extração.

### Revisão offline e estudo controlado de pose em Campo Aberto

`scripts/behavior/consolidate_oft_review.py` verifica a exportação offline,
o HTML original, o plano amostral, o catálogo e os bytes dos vídeos. O
manifesto de entrada registra os hashes dos artefatos. A tabela de visibilidade
inclui os pontos ausentes e a tabela de pose contém as coordenadas visíveis.
Preencha `metadata/review_confirmation.csv` com o registro do laboratório.
Use evidência de uso anterior para excluir gravações ou grupos relacionados
da seleção independente.

`scripts/behavior/oft_blind_qc.py build` gera um HTML autônomo para o segundo
observador e uma chave para o custodiante. Entregue ao observador somente o
HTML da revisão cega. Peça os cinco estados anatômicos e uma caixa desenhada
ao arrastar sobre o corpo visível. O comando `score` reúne erros quando ambos veem o
ponto, discordâncias de visibilidade e caixas válidas. Compare os estratos
aleatório e de dificuldade elevada e registre a decisão do laboratório sobre
as definições anatômicas. A imagem pode revelar características do animal ou
da arena a um observador familiarizado com as gravações.

`scripts/behavior/oft_adjudication.py build` reúne somente os quadros com
discordâncias ou pontos pendentes. O laboratório pode adotar uma das marcas,
ajustar a posição ou escolher um estado sem coordenadas. O relatório de
referência humana informa PCK a 5, 10 e 20 pixels entre os observadores,
incluindo as ausências do segundo observador no denominador de pontos
visíveis ao primeiro. O comando `finalize` exige todas as decisões da fila,
confere os hashes dos insumos e publica uma nova revisão. As duas marcações
originais ficam arquivadas no acervo privado. O meio do dorso é medido a meio
percurso da linha dorsal projetada da nuca à base da cauda.

O custodiante usa `scripts/behavior/freeze_oft_review_study.py` após receber
as identidades confirmadas, o relatório de concordância, a revisão final e
um JSON de adjudicação com `reviewedBy`, `definitionReview`,
`qcReportSha256` e `finalReviewSha256`. Os índices amostrais são preservados.
O congelamento liga animal, sessão, origem e SHA-256. Se as gravações com
histórico desconhecido impedirem um teste interno independente, use
`--external-test` para congelar treino e validação. O teste fica pendente
para uma coorte externa e os resultados são de desenvolvimento.

Para o estudo exploratório, `--provisional-split` usa as identidades e a
divisão de desenvolvimento aprovadas. O manifesto registra o quadro sem
rótulos que foi excluído e os pontos mascarados por ausência, por
discordância de visibilidade ou por diferença acima de 20 pixels no meio
do dorso. Coordenadas incertas ficam nulas e não entram na perda nem na
localização de referência. A data compartilhada de aquisição fica no
catálogo. Cada animal e sessão aparecem em uma única partição. As duas
marcações originais permanecem arquivadas.

A custódia da revisão
integral e do teste requer um diretório acessível só ao custodiante. Entregue
ao desenvolvimento exclusivamente a saída `pack` de
`scripts/behavior/oft_resnet50_learning_curve.py`. O empacotador recebe o
estudo congelado, os originais, o FFmpeg, o YAML de pré-processamento e uma
execução local por vídeo de treino e validação, ou um cache produzido por
`scripts/behavior/prepare_oft_detector_crops.py` quando não houver
rastreios OpenCV comparáveis. Use a mesma fonte de caixas para o pacote
inteiro. Para gerar o arquivo de envio, passe `--zip --output
OFT-Colab-desenvolvimento.zip`. O empacotador inclui apenas PNGs,
coordenadas e recortes dessas duas partições e confere a integridade do ZIP.

Se for necessário avaliar o detector com a área calibrada, use
`scripts/behavior/prepare_oft_arena_crops.py` com as referências de piso e
borda de cada gravação e o pacote nativo congelado. O comando usa o
registro de câmera, a máscara e o filtro de centro existentes no app.
O registro acompanha pontos do piso entre quadros sucessivos e volta à
referência da calibração para manter a geometria estável. Quando parte da
arena sai da imagem, a detecção usa a interseção da arena rastreada com
o quadro. Ausência de registro confiável ou da arena visível é registrada
como recorte indisponível. Em máquinas com memória suficiente,
é possível distribuir as gravações em grupos com `--shards N` e `--shard I`
(índice iniciado em zero). Use `--seal` com os mesmos parâmetros do detector
após todos os grupos. O índice só é publicado com o inventário completo.
Mantenha o cache calibrado separado e passe o seu caminho para
`--crop-corpus`. Use `--source-bundle` para reaproveitar os PNGs verificados
da mesma revisão e partição. Identifique a política de recorte de cada
comparação nos resultados.

Use `scripts/behavior/run_oft_development_benchmark.py --help` para rodar as
variantes de diagnóstico. A usa a geometria de exibição salva. B e D usam
caixas OpenCV observadas com HRNet e Wistar Lab. C e E usam caixas de revisão
humana nos quadros em comum. F executa o detector neural congelado com
aquisição independente por quadro esparso e usa sua caixa corporal bruta
no Wistar Lab. A versão F mede esse contraste por quadro. A estimativa de
custo da sequência inteira exige o detector em vídeo com sua associação temporal.
A comparação de caixas humanas usa a mesma política de recorte de cada
estimador. Com compensação de câmera, projete a caixa humana para o quadro
estabilizado antes da inferência do Wistar Lab. A comparação dos modelos usa
o pixel original exibido e a distância
humana entre a cabeça e a base da cauda para normalização. Os indicadores
incluem o denominador de pontos observáveis e o subconjunto com previsão
aceita. `scripts/behavior/summarize_oft_development.py` reúne execuções
compatíveis e calcula comparações com a mesma cobertura, nas mesmas
previsões disponíveis e por animal quando as identidades são confirmadas.

Abra o notebook [ResNet-50 no Colab](../scripts/behavior/BehaviorTracker_OFT_ResNet50_Colab.ipynb)
em um runtime GPU. O treino reutiliza o recorte nativo e um modelo de pose
do DeepLabCut. A inicialização é o [timm ResNet-50 A1 para ImageNet-1k](https://huggingface.co/timm/resnet50.a1_in1k/commit/93271f4677dbf7b4d7f7e7d9d7811bd66c327e56),
com licença Apache-2.0 declarada pelo publicador e SHA-256 fixado. As
curvas com 100, 200, 400 e todos os exemplos elegíveis compartilham o mesmo conjunto
de validação. Os subconjuntos de treino são aninhados e alternam entre
animais. A escolha do checkpoint usa PCK a 10 pixels com o mesmo peso
por animal e considera os pontos visíveis sem previsão. Registre os
resultados nos tamanhos possíveis e repita os promissores com outras sementes.

No Colab, abra o notebook com aceleração por GPU. Envie
`OFT-Colab-source.zip` e `OFT-Colab-desenvolvimento.zip` para `/content`
no painel Arquivos e execute as células na ordem. Ao terminar, baixe
`OFT-Colab-resultados.zip` pelo painel Arquivos. O acervo integral de
anotações, a chave de cegamento e os arquivos de teste ficam com o custodiante.
Se uma execução for interrompida e os arquivos de saída ainda estiverem
disponíveis, a célula de treino retoma a última época completa com as
mesmas configurações, o estado do otimizador e a ordem dos exemplos.

Rode `scripts/behavior/evaluate_oft_resnet50_validation.py evaluate` em
processos de CPU separados para ResNet-50, HRNet e Wistar Lab. A avaliação
usa os mesmos quadros e caixas corporais, com o pré-processamento nativo
de cada modelo. O relatório inclui emissão por estado de visibilidade,
erro de direção da cabeça e do corpo, inversões, tempo e pico de memória.
Use `compare` com os relatórios produzidos a partir do mesmo pacote para
medir desempenho em todos os quadros observáveis e nas predições em comum.
Após completar a série, execute
`scripts/behavior/report_oft_learning_curve.py` com `--bundle`, um `--run`
por tamanho, `--comparison` para o candidato selecionado e `--output`.
O relatório confere os hashes, a coorte de validação, os subconjuntos
aninhados e o checkpoint usado na comparação dos três métodos.

Se a comparação em validação justificar selecionar um ResNet-50, rode
`scripts/behavior/export_oft_pose_onnx.py resnet50` com `--development`,
`--training-run`, `--validation-comparison`, `--runtime-python` e `--output`.
O comando confere o hash do checkpoint avaliado e testa a paridade em
lotes de tamanhos diferentes no ONNX Runtime do aplicativo. O pacote
registra diferenças de posição e confiança, mudanças nas decisões de
emissão e custo no runtime. A promoção depende dos critérios abaixo.

#### Critérios propostos para congelar antes do teste

- Escolha em validação o ponto de operação, o concorrente de referência e a
  configuração do candidato. No teste, exija ganho de pelo menos 5 pontos
  percentuais no PCK normalizado por animal para centro da cabeça e base da
  cauda em média. Use tolerância de 10% da distância humana cabeça–cauda e
  inclua as ausências de previsão.
- Exija que a cobertura de cada um desses pontos caia no máximo 5 pontos
  percentuais. Compare inversões e erro angular em cobertura equivalente e
  registre também os resultados em todos os pares observáveis. Use intervalos
  de incerteza por reamostragem dos grupos de animais e sessões. Se os dados
  forem insuficientes para distinguir ganho ou deterioração, a decisão fica
  inconclusiva.
- Avalie pose bruta, geometria, suavização e recuperação em ablações pareadas
  de validação com uma alteração de cada vez. Congele a variante escolhida,
  o protocolo e o critério científico antes de usar o teste independente.
- Compare custo de CPU na mesma máquina, com lote, threads e vídeo iguais.
  O limite proposto é 25% acima da mediana de tempo do concorrente. Verifique
  a paridade ONNX com coordenadas a até 0,05 pixel de diferença, scores a
  até 0,0001 e nenhuma mudança na decisão no limiar. Guarde as versões
  anteriores para recuperação se houver regressão.

### Treino e avaliação de pose em várias gravações

Use o ambiente Python de pesquisa Wistar, com PyTorch e DeepLabCut. Para cada gravação, use uma execução concluída de Campo Aberto pelo modo **Máquina local**, com o original na orientação exibida. Informe a pasta com `request.json`, `status.json` e `samples.jsonl` (no Windows, fica em `%APPDATA%\com.behavetracker.desktop\local-tracking\ID_DA_EXECUCAO`). O treinador confere o SHA-256 dos bytes processados e o PTS dos quadros. Se o trabalho usou uma cópia otimizada, execute o rastreamento no original para montar os recortes desta avaliação.

```sh
python scripts/behavior/oft_anatomy_lab.py fit --model cnn5 \
  --dataset DESENVOLVIMENTO/pose-dataset.json --catalog CATALOGO_JSON --splits SPLITS_JSON \
  --config models/wistar_df_v2/pytorch_config.yaml \
  --tracking-run VIDEO_TREINO_A=EXECUCAO_A --tracking-run VIDEO_TREINO_B=EXECUCAO_B \
  --output DIRETORIO_PRIVADO_DE_PESOS
```

Repita `--tracking-run` para cada gravação presente na partição de treino exportada. Apenas a partição `train` entra no ajuste. O relatório identifica as gravações, os hashes de entrada, os recortes disponíveis e os alvos visíveis que chegam à rede. Em vídeos com compensação de câmera, a caixa que o rastreador expressa em coordenadas do piso é projetada no quadro original antes do recorte. O `cnn5` serve como candidato de referência simples. Para a comparação HRNet, use `--model hrnet --initial SNAPSHOT_WISTAR_VERIFICADO`. Em predição, esse comando sem `--checkpoint` roda o HRNet original.

Rode o mesmo script com `predict --partition validation`, `--checkpoint DIRETORIO_PRIVADO_DE_PESOS/model.pt` e uma execução local por gravação congelada da validação. Use os relatórios de validação para escolher modelo e limiar. Depois, com essas escolhas fixadas, repita com `--partition test`, o dataset de teste exportado à parte e suas execuções locais. A predição gera saídas por gravação sem ler os rótulos CSV. O comando a seguir avalia uma subpasta de cada vez com a referência correspondente.

```sh
python scripts/behavior/evaluate_oft_pose.py PREDICOES/VIDEO_ID METRICAS/VIDEO_ID \
  --reference DATASET/PARTICAO/VIDEO_ID/human-reference.csv \
  --thresholds LIMIAR_PREDEFINIDO
```

Quadros sem caixa observada continuam no denominador de cobertura e de PCK. Reporte a cobertura junto do erro e das inversões. Compare os candidatos sobre as mesmas execuções locais para medir o efeito da pose com recortes iguais. Mantenha pesos, relatórios e dados experimentais na pasta privada.

Para incluir o Wistar Lab ResNet-50 já disponibilizado pelo aplicativo, rode `scripts/behavior/predict_oft_wistar_baseline.py` no ambiente Python local do app, com o ONNX Runtime da versão do manifesto. Passe os mesmos `--dataset`, `--catalog`, `--splits`, `--partition` e `--tracking-run` da predição, mais `--model-dir` para a pasta `wistar-lab-v1` e um `--output` próprio. A comparação usa a mesma caixa original por quadro. Cada modelo aplica sua própria transformação de entrada. O Wistar Lab oferece quatro dos cinco pontos canônicos. O ponto ausente entra como não emitido na medida de cobertura. Informe a segunda predição com `--compare-to` no avaliador e use `--pair-thresholds` para indicar os limiares previamente escolhidos.

Para comparar as execuções completas, passe a pasta de saída de cada predição e o limiar selecionado na validação.

```sh
python scripts/behavior/benchmark_oft_pose_cohort.py \
  --dataset DATASET/pose-dataset.json --catalog CATALOGO_JSON --splits SPLITS_JSON --partition validation \
  --candidate WistarLab PREDICAO_WISTAR LIMIAR_WISTAR \
  --candidate HRNet PREDICAO_HRNET LIMIAR_HRNET --output BENCHMARK_PRIVADO
```

O relatório agrupa gravações repetidas pelo ID congelado de animal e dá o mesmo peso a cada animal na média final. O PCK considera todos os pontos humanos visíveis, inclusive aqueles sem predição. O relatório inclui PCK até 10 px e até 10% da diagonal da caixa observada, emissão sobre pontos oclusos ou fora de vista e inversões de cabeça e cauda. O erro pareado usa os pontos visíveis emitidos por ambos os candidatos e mostra a cobertura desse subconjunto. A tabela de tempo mede apenas a etapa de inferência. Compare o tempo com a mesma máquina, dispositivo, número de threads e tamanho de lote.

Depois de escolher os finalistas na validação, registre a escolha antes de avaliar o teste.

```sh
python scripts/behavior/freeze_oft_pose_test.py \
  --validation-report BENCHMARK_VALIDACAO/report.json \
  --candidate WistarLab --candidate HRNet --output PLANO_TESTE_PRIVADO.json
```

Use `--partition test --test-plan PLANO_TESTE_PRIVADO.json` no benchmark final. Passe as predições do teste com os mesmos nomes e limiares dos candidatos escolhidos. O benchmark verifica os pesos, a configuração, o runtime e o código de avaliação antes de pontuar. O novo relatório registra os hashes do plano de teste e do relatório de validação.

### Verificação do candidato em ONNX

Use o ambiente de pesquisa com PyTorch, DeepLabCut e ONNX para gerar o grafo. Passe em `--runtime-python` o Python local do aplicativo com a versão de ONNX Runtime indicada no manifesto Wistar Lab. Informe os recortes usados na validação e o limiar escolhido nessa partição. Para um candidato HRNet, informe também o snapshot de inicialização com `--initial`.

```sh
python scripts/behavior/export_oft_pose_onnx.py \
  --dataset DESENVOLVIMENTO/pose-dataset.json --catalog CATALOGO_JSON --splits SPLITS_JSON \
  --checkpoint PESOS_PRIVADOS/model.pt --config models/wistar_df_v2/pytorch_config.yaml \
  --runtime-python PYTHON_LOCAL_DO_APLICATIVO --tracking-run VIDEO_VALIDACAO=EXECUCAO_LOCAL \
  --threshold LIMIAR_FIXADO --output CANDIDATO_ONNX_PRIVADO
```

O script compara lotes de um e de vários quadros, mede a diferença nas coordenadas originais e confere as decisões de confiança e de aceitação espacial. O diretório de saída só é gravado após a paridade. Ele contém o grafo `pose.onnx`, a configuração do recorte e o relatório com os hashes. O candidato usa tensores RGB preparados pelo mesmo recorte do treinador, no formato NCHW float32. A paridade verifica a conversão do modelo. A precisão em animais independentes continua sendo medida no benchmark de teste.

## Comparação de filtros de pose

```sh
python3 scripts/compare-pose-filters.py \
  --pose private/validation/pose.csv \
  --reference private/validation/human-reference.csv \
  --video-sha256 SHA256_DO_VIDEO_ORIGINAL \
  --annotator OBSERVADOR_1 \
  --output private/validation/filter-comparison.json
```

Crie o diretório de saída e forneça as exportações da sua própria sessão. O
comparador preserva as entradas e escreve JSON, CSV e Markdown. MAE, RMSE e
PCK@5/10 px exigem pontos humanos visíveis, aprovados por outro identificador e
pareados no mesmo relógio nas variantes comparadas. Se houver dois observadores
aprovados no mesmo ponto, selecione um com `--annotator`. Confira a associação
entre pose e vídeo: o CSV canônico de pose não contém o SHA-256 do original.
PTS divergentes interrompem a comparação; sem referência aprovada, as métricas
espaciais ficam indisponíveis. Jitter, saltos, lacunas e cobertura são descritores,
não evidência de precisão anatômica. O filtro One Euro permanece experimental.

## Comparação anatômica em Campo Aberto

A [especificação pré-implementação do rastreamento anatômico V2](research/OFT_ANATOMICAL_TRACKING_V2.md)
documenta a auditoria do código, a variante híbrida proposta, as referências
primárias e os critérios de avaliação. O procedimento abaixo descreve a CLI atual.

Use `scripts/behavior/compare_oft_anatomy.py` para comparar os marcadores
existentes com o HRNet Wistar bruto e com o HRNet suavizado. Cada execução usa
o motor indicado em `--provider` para escolher recortes já observados. O HRNet e
o HRNet suavizado compartilham as mesmas predições. Quando há compensação de
câmera, os marcadores da silhueta e as caixas de recorte são projetados para
os pixels do vídeo original exibido. Para localizar erros de recorte, o
relatório indica onde faltou a caixa e onde um ponto humano ficou
fora dela. Trechos sem evidência suficiente ficam sem coordenadas. Pontes
curtas entre previsões compatíveis têm o estado `estimated`.

O comparador exporta focinho, centro da cabeça, nuca, dorso e base da cauda do
HRNet. A geometria atual fornece os dois marcadores de extremidade.
`--crop-margin` permite variar a margem externa por lado, como fração da caixa.
`--short-gap-crops` é uma intervenção diagnóstica opcional que usa a união de
caixas observadas vizinhas em lacunas curtas de detecção. A origem é registrada
como `neighbor_union`, separada de caixas observadas.

1. Selecione as gravações com `scripts/select-validation-pilot.py`. Prefira
   animais e sessões distintos e registre, antes da comparação, quais vídeos
   serão usados para desenvolvimento e quais ficarão reservados para o teste.
   Inclua caminhada, giros, recuo, rearing, parede e oclusão. Para medir duração
   das inversões, anote também sequências de quadros consecutivos. O trecho
   conhecido do CA01 em torno de 1:40 é útil como regressão de desenvolvimento.
2. Em **Arquivos › Referência humana**, anote `head_midpoint` como o centro da cabeça
   projetado na imagem, entre a linha dos olhos e a base das orelhas, e
   `tail_base` na junção da cauda com o tronco. Anote sobre o vídeo sem marcadores, use o estado de
   visibilidade de cada ponto, peça revisão por outro observador e exporte o
   CSV. Guarde o conjunto de referência e os relatórios em diretórios privados.
3. Use o vídeo efetivamente analisado, o `samples.jsonl` e seu
   `layer_manifest.json`. O CSV humano deve usar o SHA-256, os índices e o
   relógio desse vídeo. Se os motores receberam arquivos diferentes (por
   exemplo, original e cópia otimizada), faça uma avaliação por arquivo com
   referência nas coordenadas correspondentes e compare as variantes dentro de
   cada execução. Para isolar o efeito do motor, rode os dois sobre a mesma
   entrada quando possível. Mantenha um manifesto que relacione variantes da
   mesma gravação para que elas integrem a mesma partição.

Exemplo com o ambiente Python Wistar da aplicação, que já inclui DeepLabCut,
PyTorch, NumPy e OpenCV. O diretório de pesos contém o `pytorch_config.yaml` e
o checkpoint HRNet conferidos pelos hashes do pacote Wistar D+F v2.

```sh
python scripts/behavior/compare_oft_anatomy.py \
  --video private/validation/recording.mp4 --video-sha256 SHA256_DO_VIDEO \
  --samples private/validation/samples.jsonl \
  --manifest private/validation/layer_manifest.json \
  --models /caminho/para/models/wistar_df_v2 \
  --provider local --device cpu \
  --reference private/validation/human-reference.csv \
  --output private/validation/anatomy-local
```

No Colab, disponibilize a mesma revisão do repositório e use
`--provider colab --device cuda` em um runtime com GPU e DeepLabCut 3.0.2.
Use os artefatos da execução Colab como entrada. A opção `--ffprobe` aceita o
caminho do FFprobe empacotado pelo aplicativo. Use `--start-frame` e
`--end-frame` (exclusivo) para isolar um trecho. Preserve o limiar de confiança
escolhido no conjunto de desenvolvimento ao rodar o teste. O limiar inicial
é 0,60 e pode ser definido com `--confidence`. O score é a saída da rede.

O comparador escreve `predictions.csv` e `report.json` em um diretório novo.
`hrnet_candidates.csv` preserva os candidatos brutos, seus scores e a decisão
do filtro. `crops.csv` registra a caixa passada ao DLC e os offsets e escalas do
recorte efetivamente aplicado.
Ele registra tempos de carga, leitura, inferência e filtro separadamente. O
baseline vem dos artefatos existentes. Para medir o tempo do motor completo
ou a latência do Colab, registre também as execuções originais e os tempos de
decodificação, detecção, renderização e transferência conforme o ambiente. O
relatório registra a versão temporal do baseline para identificar artefatos
históricos.

Com referência aprovada, o relatório inclui erro mediano e P95 em pixels,
PCK a 10 px, cobertura entre pontos visíveis e inversões nos quadros em que
ambos os pontos são visíveis e comparáveis. Uma inversão exige que cada
previsão fique mais próxima do outro ponto com uma margem de 10% da distância
humana cabeça–cauda. A duração de cada episódio é um limite inferior entre
quadros consecutivos anotados. Estimativas em lacunas são contabilizadas à
parte. Sem referência aprovada, o campo de precisão fica indisponível.

## Validação do Wistar Lab V1 e da recuperação de orientação

1. Congele o vídeo original e seus PTS, as caixas, a transformação dos recortes e o SHA-256 do modelo. Compare OpenCV, Wistar Lab V1 e a segunda passagem com a mesma configuração corporal. Confira a igualdade das métricas clássicas e dos PTS ao ativar a anatomia. Na ablação de recorte, registre cada mudança de caixa e a ocupação efetiva do animal na entrada da rede.
2. Anote visibilidade e localização por landmark de forma cega. Para orientação, registre uma seta humana do posterior para o anterior com a predição oculta. Depois, em uma etapa assistida, revise a qualidade do eixo e a identidade da extremidade anterior. Mantenha identificação do observador, procedência da anotação, frame e PTS. Divida o acervo por sessão ou animal e reserve uma partição separada para ajuste de limiares. Quadros de uma gravação usada no desenvolvimento servem para regressão.
3. Calcule o erro espacial em pixels originais. Registre separadamente PCK a 10 px e PCK a 10% da distância humana entre o centro da cabeça e a base da cauda, incluindo o denominador elegível. Compare candidatos brutos e acertos emitidos, cobertura de pontos visíveis, falsa emissão em oclusão e qualidade dos novos sentidos. Relate erro polar, casos acima de 90° e 150° e inversões por troca das duas extremidades. Use erro axial módulo 180° quando houver apenas um eixo geométrico.
4. Meça recorte, inferência, tracking e exportação separadamente. Teste paridade FP32 no tensor, na coordenada remapeada e nas decisões do limiar. Inclua padding, oclusões e casos limítrofes. Registre tolerâncias, backend e tempo de processamento de vídeo completo à parte. Compare as condições de referência com o mesmo suporte de quadros.

O [registro de evidências do Wistar Lab V1](research/WISTAR_LAB_V1_EVIDENCIAS.md) documenta as amostras e os resultados das duas gravações de desenvolvimento. A [documentação da execução local](research/WISTAR_LAB_V1_LOCAL.md) descreve as saídas e a opção de recuperação.

## Benchmark do motor OpenCV

```sh
python3 scripts/benchmark-opencl.py \
  --case sessao:private/validation/video.mp4:private/validation/config.json \
  --python PYTHON_COM_OPENCV \
  --warmups 1 --repeats 2 --versions current \
  --output private/validation/benchmark.json
```

Use geometria/configuração própria, registre o ambiente, carga da máquina,
versões e hashes. O script registra CPU/OpenCL, cobertura, recursos, tempos e
comparações pareadas. `OpenCL solicitado` só indica uso efetivo da GPU quando
`computeBackend` o confirmar. Comparações com `--versions both` incluem todas
as diferenças entre `HEAD` e a árvore de trabalho. Tempo de processamento não
mede precisão anatômica. Consulte também o
[processamento clássico](local-classical-processing.md) para preparar filas de
revisão e comparar execuções preservando os dados originais.

## Limites e preservação

Testes sintéticos verificam contratos e regressões; não substituem anotação
independente, concordância entre observadores nem validação em novos animais e
sessões. Erros de início/fim de eventos exigem rótulos humanos temporais aprovados
e um comparador correspondente. Nenhum resultado ou tamanho de amostra é
estabelecido por este guia. Preserve os dados e ambientes em armazenamento privado
apropriado, conforme [REPRODUCIBILITY.md](REPRODUCIBILITY.md).
